import { OcrEngine } from "@ocr-web/core";
import * as pdfjsLib from "pdfjs-dist";

import {
	OCR_ENGINE_MISSING_CODE,
	type OcrBridge,
	type OcrImageStartPayload,
	type OcrPageResult,
	type OcrPdfStartPayload,
} from "../shared/ocr-runner-protocol.js";

declare global {
	interface Window {
		__tengenOcr: OcrBridge;
	}
}

// pdf.js 随 runner 打包（文字层与页面渲染不依赖 OCR 引擎）。Resolving via
// `new URL("...", import.meta.url)` keeps the path correct after vite's
// content-hashed bundling moves the entry script around.
const pdfWorkerSrc = new URL("../pdf/pdf.worker.min.mjs", import.meta.url).toString();
// onnxruntime-web 的 wasm 与 PP-OCRv5 模型由用户按需安装在同一个目录里，主进程随 start 传入目录 URL。
let engineBaseUrl: string | null = null;

class OcrEngineMissingError extends Error {}

function pipelineErrorCode(error: unknown): string {
	return error instanceof OcrEngineMissingError ? OCR_ENGINE_MISSING_CODE : "PIPELINE_ERROR";
}

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerSrc;

const ENGINE_NAME = "ocr-web@0.2.1+ppocrv5";

const logEl = document.getElementById("log") as HTMLDivElement;
function log(line: string): void {
	if (logEl) {
		logEl.textContent = `${logEl.textContent ?? ""}\n${line}`;
	}
	// console.log goes through Electron's `console-message` listener and is
	// only mirrored to stderr when the caller passed --verbose. Cheap to emit
	// always; the main process gates visibility.
	console.log(`[ocr] ${line}`);
}

function parsePageRange(spec: string, total: number): number[] {
	if (!spec || spec === "all") {
		return Array.from({ length: total }, (_, i) => i + 1);
	}
	const m = spec.match(/^(\d+)(?:-(\d+))?$/);
	if (!m) throw new Error(`Invalid pages spec: ${spec}`);
	const start = Math.max(1, Number(m[1]));
	if (start > total)
		throw new Error(`Page ${start} is out of range: the PDF has ${total} page${total === 1 ? "" : "s"}.`);
	const end = m[2] ? Math.min(total, Number(m[2])) : start;
	if (end < start) throw new Error(`Invalid pages spec: ${spec}`);
	const out: number[] = [];
	for (let i = start; i <= end; i++) out.push(i);
	return out;
}

// ---------------------------------------------------------------------------
// PDF text-layer extraction (preferred, near-perfect accuracy)
// ---------------------------------------------------------------------------

interface TextLayerPageResult {
	text: string;
	width: number;
	height: number;
}

async function extractTextLayer(
	pdf: pdfjsLib.PDFDocumentProxy,
	pageNum: number,
	dpi: number,
): Promise<TextLayerPageResult> {
	const page = await pdf.getPage(pageNum);
	const scale = dpi / 72;
	const viewport = page.getViewport({ scale });
	const textContent = await page.getTextContent();
	type Row = { y: number; items: { x: number; text: string }[] };
	const rows: Row[] = [];
	for (const item of textContent.items) {
		if (!("str" in item)) continue;
		const text = item.str;
		if (!text) continue;
		const x = item.transform[4] as number;
		const y = item.transform[5] as number;
		const row = rows.find((r) => Math.abs(r.y - y) < 2);
		if (row) {
			row.items.push({ x, text });
		} else {
			rows.push({ y, items: [{ x, text }] });
		}
	}
	rows.sort((a, b) => b.y - a.y);
	for (const r of rows) r.items.sort((a, b) => a.x - b.x);
	const lines = rows.map((r) => r.items.map((i) => i.text).join("")).filter((l) => l.length > 0);
	page.cleanup();
	return {
		text: lines.join("\n"),
		width: Math.ceil(viewport.width),
		height: Math.ceil(viewport.height),
	};
}

async function renderPageToCanvas(
	pdf: pdfjsLib.PDFDocumentProxy,
	pageNum: number,
	dpi: number,
): Promise<{ canvas: HTMLCanvasElement; width: number; height: number }> {
	const page = await pdf.getPage(pageNum);
	const scale = dpi / 72;
	const viewport = page.getViewport({ scale });
	const canvas = document.createElement("canvas");
	canvas.width = Math.ceil(viewport.width);
	canvas.height = Math.ceil(viewport.height);
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	if (!ctx) throw new Error("Failed to obtain 2D context");
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	await page.render({ canvasContext: ctx, viewport }).promise;
	page.cleanup();
	return { canvas, width: canvas.width, height: canvas.height };
}

// ---------------------------------------------------------------------------
// Engine + PdfOcr lifecycle
// ---------------------------------------------------------------------------

let engineInstance: OcrEngine | null = null;
async function getEngine(): Promise<OcrEngine> {
	if (engineInstance) return engineInstance;
	if (!engineBaseUrl) throw new OcrEngineMissingError(OCR_ENGINE_MISSING_CODE);
	log("initializing ocr-web engine (PP-OCRv5)");
	// `@ocr-web/core@>=0.2.1` accepts file:// dictionary URLs natively (the
	// earlier prefix-allowlist bug was fixed upstream). Pass the URL straight
	// through; the library handles the fetch.
	engineInstance = await OcrEngine.create({
		models: { detection: `${engineBaseUrl}ppocrv5_det.onnx`, recognition: `${engineBaseUrl}ppocrv5_rec.onnx` },
		dictionary: `${engineBaseUrl}ppocrv5_dict.txt`,
		// Electron file:// — no SharedArrayBuffer, single thread only.
		numThreads: 1,
		wasmPaths: engineBaseUrl,
		runtime: "wasm",
		onProgress: ({ loaded, total, file }) => {
			log(`load ${file}: ${(loaded / 1024 / 1024).toFixed(1)}/${(total / 1024 / 1024).toFixed(1)} MB`);
		},
	});
	return engineInstance;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

function meanCtcConfidenceToScore(meanLogit: number): number {
	// Map [-2, +2] CTC mean logit to a 0..100 score for parity with the
	// previous engine's confidence column. ocr-web docs note logit > 0 ≈
	// "trustworthy"; clamp + linear approximates a comparable scale.
	return Math.round(Math.max(0, Math.min(1, (meanLogit + 2) / 4)) * 100);
}

async function recognizeCanvas(
	canvas: HTMLCanvasElement,
): Promise<{ text: string; lines: number; ocrDurationMs: number; confidence: number }> {
	const engine = await getEngine();
	const t0 = performance.now();
	const r = await engine.recognize(canvas);
	const ocrDurationMs = Math.round(performance.now() - t0);
	const meanConf = r.lines.length > 0 ? r.lines.reduce((acc, l) => acc + l.confidence, 0) / r.lines.length : 0;
	return {
		text: r.fullText.trim(),
		lines: r.lines.length,
		ocrDurationMs,
		confidence: meanCtcConfidenceToScore(meanConf),
	};
}

async function runImagePipeline(payload: OcrImageStartPayload): Promise<void> {
	const { sessionId, images } = payload;
	const bridge = window.__tengenOcr;
	try {
		const pages: OcrPageResult[] = [];
		for (let index = 0; index < images.length; index += 1) {
			const { bytes, mime } = images[index];
			log(`loading image ${index + 1}/${images.length} (${bytes.byteLength} bytes, ${mime})`);
			const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
			const canvas = document.createElement("canvas");
			canvas.width = bitmap.width;
			canvas.height = bitmap.height;
			const ctx = canvas.getContext("2d", { willReadFrequently: true });
			if (!ctx) throw new Error("Failed to obtain 2D context");
			ctx.fillStyle = "#ffffff";
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			ctx.drawImage(bitmap, 0, 0);
			bitmap.close();

			bridge.reportProgress(sessionId, { page: index + 1, total: images.length, phase: "ocr" });
			const { text, lines, ocrDurationMs, confidence } = await recognizeCanvas(canvas);
			log(`image ${index + 1}: lines=${lines} chars=${text.length} ms=${ocrDurationMs}`);
			pages.push({
				page: index + 1,
				text,
				width: canvas.width,
				height: canvas.height,
				source: "ocr",
				ocrDurationMs,
				confidence,
			});
			canvas.width = 0;
			canvas.height = 0;
		}
		bridge.reportProgress(sessionId, { page: images.length, total: images.length, phase: "done" });
		bridge.reportDone(sessionId, {
			totalPages: images.length,
			engine: ENGINE_NAME,
			pages,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log(`error: ${message}`);
		bridge.reportError(sessionId, pipelineErrorCode(err), message);
	} finally {
		if (engineInstance) {
			const e = engineInstance;
			engineInstance = null;
			await e.dispose().catch(() => {});
		}
	}
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<ArrayBuffer> {
	return new Promise((resolve, reject) => {
		canvas.toBlob((blob) => {
			if (!blob) {
				reject(new Error("Failed to encode page image as PNG"));
				return;
			}
			blob.arrayBuffer().then(resolve, reject);
		}, "image/png");
	});
}

async function runPdfPipeline(payload: OcrPdfStartPayload): Promise<void> {
	const { sessionId, pdfBytes, pages, dpi, preferTextLayer, textLayerMinChars, renderScanned } = payload;
	const bridge = window.__tengenOcr;
	try {
		log(`loading PDF (${pdfBytes.byteLength} bytes)`);
		// pdfjs takes ownership of the buffer when transfer is true; we cannot
		// hand the same buffer to PdfOcr afterwards. Slice once: keep one copy
		// for the text-layer probe, hand a fresh Uint8Array (over the same
		// bytes) to PdfOcr below.
		const pdfBytesU8 = new Uint8Array(pdfBytes);
		const probeDoc = await pdfjsLib.getDocument({
			data: new Uint8Array(pdfBytesU8),
			isEvalSupported: false,
		}).promise;
		const totalPages = probeDoc.numPages;
		const wanted = parsePageRange(pages, totalPages);
		log(
			`pdf opened: total=${totalPages} processing=${wanted.length} dpi=${dpi} ` +
				`preferTextLayer=${preferTextLayer} minChars=${textLayerMinChars}`,
		);

		const results: OcrPageResult[] = [];
		const ocrTodo: { page: number; canvas: HTMLCanvasElement; width: number; height: number }[] = [];

		for (const pageNum of wanted) {
			if (preferTextLayer) {
				bridge.reportProgress(sessionId, { page: pageNum, total: wanted.length, phase: "text-layer" });
				try {
					const textLayer = await extractTextLayer(probeDoc, pageNum, dpi);
					if (textLayer.text.replace(/\s+/g, "").length >= textLayerMinChars) {
						results.push({
							page: pageNum,
							text: textLayer.text,
							width: textLayer.width,
							height: textLayer.height,
							source: "text-layer",
						});
						log(`page ${pageNum}: text-layer hit (${textLayer.text.length} chars)`);
						continue;
					}
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					log(`page ${pageNum}: text-layer probe failed: ${msg}`);
				}
			}
			bridge.reportProgress(sessionId, { page: pageNum, total: wanted.length, phase: "render" });
			const rendered = await renderPageToCanvas(probeDoc, pageNum, dpi);
			if (renderScanned) {
				const imagePng = await canvasToPngBytes(rendered.canvas);
				results.push({
					page: pageNum,
					text: "",
					width: rendered.width,
					height: rendered.height,
					source: "image",
					imagePng,
				});
				rendered.canvas.width = 0;
				rendered.canvas.height = 0;
				log(`page ${pageNum}: rendered as image (${imagePng.byteLength} bytes)`);
				continue;
			}
			ocrTodo.push({ page: pageNum, ...rendered });
		}

		if (ocrTodo.length > 0) {
			// We bypass `@ocr-web/pdf`'s internal PDF loader and feed canvases
			// straight to the engine. In the embedded Electron pipeline this is
			// both more diagnosable (we can inspect/persist the rendered canvas
			// if a page fails) and avoids version drift between PdfOcr's bundled
			// pdfjs and ours.
			for (let i = 0; i < ocrTodo.length; i++) {
				const { page, canvas, width, height } = ocrTodo[i];
				bridge.reportProgress(sessionId, { page, total: ocrTodo.length, phase: "ocr" });
				const { text, lines, ocrDurationMs, confidence } = await recognizeCanvas(canvas);
				log(`page ${page}: lines=${lines} chars=${text.length} ms=${ocrDurationMs}`);
				results.push({ page, text, width, height, source: "ocr", ocrDurationMs, confidence });
				canvas.width = 0;
				canvas.height = 0;
			}
		}

		await probeDoc.cleanup();
		await probeDoc.destroy();

		// Restore the user-requested order (text-layer hits were appended as we
		// went; OCR results were appended after the loop).
		results.sort((a, b) => a.page - b.page);

		bridge.reportProgress(sessionId, { page: wanted.length, total: wanted.length, phase: "done" });

		bridge.reportDone(sessionId, {
			totalPages,
			engine: ENGINE_NAME,
			pages: results,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log(`error: ${message}`);
		bridge.reportError(sessionId, pipelineErrorCode(err), message);
	} finally {
		if (engineInstance) {
			const e = engineInstance;
			engineInstance = null;
			await e.dispose().catch(() => {});
		}
	}
}

function main(): void {
	const url = new URL(window.location.href);
	const sessionId = url.searchParams.get("sessionId");
	if (!sessionId) {
		log("missing sessionId");
		return;
	}
	const bridge = window.__tengenOcr;
	if (!bridge) {
		log("__tengenOcr bridge not exposed by preload");
		return;
	}
	bridge.onStart((payload) => {
		engineBaseUrl = payload.engineBaseUrl;
		if (payload.kind === "image") {
			void runImagePipeline(payload);
		} else {
			void runPdfPipeline(payload);
		}
	});
	bridge.notifyReady(sessionId);
	log(`ready: ${sessionId}`);
}

main();
