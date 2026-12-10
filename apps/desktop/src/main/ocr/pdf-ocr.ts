import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain } from "electron";
import {
	OCR_RUNNER_CHANNELS,
	type OcrFinalResult,
	type OcrProgressEvent,
	type OcrPageResult as OcrRunnerPageResult,
	type OcrStartPayload,
} from "../../shared/ocr-runner-protocol.js";
import { OcrEngineMissingError, ocrEngineBaseUrl, resolveInstalledOcrEngineDirectory } from "./ocr-engine.js";

export type { OcrProgressEvent } from "../../shared/ocr-runner-protocol.js";

export interface OcrPageResult extends Omit<OcrRunnerPageResult, "imagePng"> {
	/** Absolute path of the rendered page PNG (source "image" only). */
	image?: string;
}

export interface PdfOcrInput {
	pdfPath: string;
	pages: string;
	dpi: number;
	langs: string[];
	preferTextLayer: boolean;
	textLayerMinChars: number;
	/** When set, skip OCR and render pages without a text layer into this directory. */
	renderScannedDir?: string;
	debug: boolean;
	onProgress?: (event: OcrProgressEvent) => void;
	onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface ImageOcrInput {
	imagePath: string;
	langs: string[];
	debug: boolean;
	onProgress?: (event: OcrProgressEvent) => void;
	onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface ImagesOcrInput {
	images: readonly { imagePath: string }[];
	langs: string[];
	debug: boolean;
	onProgress?: (event: OcrProgressEvent) => void;
	onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface PdfOcrResult {
	totalPages: number;
	engine: string;
	pages: OcrPageResult[];
}

const IMAGE_EXT_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".gif": "image/gif",
};

function resolveRunnerEntry(): { html: string; preload: string } {
	const appRoot = app.isPackaged ? app.getAppPath() : process.cwd();
	const resDir = app.isPackaged ? appRoot : join(appRoot, "dist");
	return {
		html: join(resDir, "ocr-runner/index.html"),
		preload: join(resDir, "ocr-preload/index.js"),
	};
}

let sessionCounter = 0;

interface OcrSessionHooks {
	debug: boolean;
	onProgress?: (event: OcrProgressEvent) => void;
	onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * Spin up the hidden BrowserWindow, send the start payload once the renderer
 * signals ready, and resolve when the renderer reports done. Used by both PDF
 * and image OCR entry points so the IPC plumbing stays in one place.
 */
async function runOcrInWindow(
	hooks: OcrSessionHooks,
	buildStartPayload: (sessionId: string) => OcrStartPayload,
): Promise<OcrFinalResult> {
	const sessionId = `ocr-${process.pid}-${++sessionCounter}`;
	const { html, preload } = resolveRunnerEntry();

	const win = new BrowserWindow({
		show: false,
		width: 1024,
		height: 1024,
		webPreferences: {
			preload,
			contextIsolation: true,
			nodeIntegration: false,
			// Trusted local content loaded via file://. Disabling webSecurity lets
			// the WASM/model fetches from sibling file:// paths bypass CORS.
			webSecurity: false,
		},
	});

	win.webContents.on("will-navigate", (event) => event.preventDefault());
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

	// Always surface renderer-side warnings/errors — they're a critical signal
	// when something silently fails inside ocr-web (e.g. wasm fetch, model
	// load). Info-level mirroring stays gated behind --verbose.
	win.webContents.on("console-message", (_event, level, message) => {
		const lvl: "info" | "warn" | "error" = level >= 3 ? "error" : level === 2 ? "warn" : "info";
		if (lvl !== "info" || hooks.debug) {
			hooks.onLog?.(lvl, message);
		}
	});
	win.webContents.on("did-fail-load", (_event, code, description, validatedURL) => {
		hooks.onLog?.("error", `did-fail-load ${code} ${description} ${validatedURL}`);
	});
	win.webContents.on("preload-error", (_event, preloadPath, error) => {
		hooks.onLog?.("error", `preload-error ${preloadPath}: ${error.message}`);
	});

	const cleanupHandlers: Array<() => void> = [];
	const off = () => {
		for (const h of cleanupHandlers) {
			try {
				h();
			} catch {
				// best-effort
			}
		}
	};

	try {
		const result = await new Promise<OcrFinalResult>((resolvePromise, rejectPromise) => {
			let started = false;
			const onReady = (event: Electron.IpcMainEvent, payload: { sessionId: string }) => {
				if (event.sender !== win.webContents || payload?.sessionId !== sessionId) return;
				if (started) return;
				started = true;
				win.webContents.send(OCR_RUNNER_CHANNELS.START, buildStartPayload(sessionId));
			};

			const onProgress = (event: Electron.IpcMainEvent, payload: { sessionId: string; event: OcrProgressEvent }) => {
				if (event.sender !== win.webContents || payload?.sessionId !== sessionId) return;
				hooks.onProgress?.(payload.event);
			};

			const onDone = (event: Electron.IpcMainEvent, payload: { sessionId: string; result: OcrFinalResult }) => {
				if (event.sender !== win.webContents || payload?.sessionId !== sessionId) return;
				resolvePromise(payload.result);
			};

			const onError = (
				event: Electron.IpcMainEvent,
				payload: { sessionId: string; code: string; message: string },
			) => {
				if (event.sender !== win.webContents || payload?.sessionId !== sessionId) return;
				const err = new Error(payload.message || "OCR failed");
				(err as Error & { code?: string }).code = payload.code;
				rejectPromise(err);
			};

			ipcMain.on(OCR_RUNNER_CHANNELS.READY, onReady);
			ipcMain.on(OCR_RUNNER_CHANNELS.PROGRESS, onProgress);
			ipcMain.on(OCR_RUNNER_CHANNELS.DONE, onDone);
			ipcMain.on(OCR_RUNNER_CHANNELS.ERROR, onError);
			cleanupHandlers.push(
				() => ipcMain.off(OCR_RUNNER_CHANNELS.READY, onReady),
				() => ipcMain.off(OCR_RUNNER_CHANNELS.PROGRESS, onProgress),
				() => ipcMain.off(OCR_RUNNER_CHANNELS.DONE, onDone),
				() => ipcMain.off(OCR_RUNNER_CHANNELS.ERROR, onError),
			);

			win.webContents.once("render-process-gone", (_e, details) => {
				rejectPromise(new Error(`OCR renderer crashed: ${details.reason}`));
			});

			const url = new URL(pathToFileURL(html).toString());
			url.searchParams.set("sessionId", sessionId);
			win.loadURL(url.toString()).catch(rejectPromise);
		});
		return result;
	} finally {
		off();
		if (!win.isDestroyed()) {
			win.close();
		}
	}
}

/**
 * PDF 路径不强制要求 OCR 引擎：文字层读取与 `renderScannedDir` 的页面渲染只用 pdf.js。
 * 只有确实需要识别扫描页而引擎未安装时，runner 才以 OCR_ENGINE_MISSING 失败。
 */
export async function runPdfOcr(input: PdfOcrInput): Promise<PdfOcrResult> {
	const engineDirectory = await resolveInstalledOcrEngineDirectory();
	const pdfBytes = await readFile(input.pdfPath);
	const arrayBuffer = pdfBytes.buffer.slice(
		pdfBytes.byteOffset,
		pdfBytes.byteOffset + pdfBytes.byteLength,
	) as ArrayBuffer;

	const result = await runOcrInWindow(
		{ debug: input.debug, onProgress: input.onProgress, onLog: input.onLog },
		(sessionId) => ({
			sessionId,
			kind: "pdf",
			pdfBytes: arrayBuffer,
			pages: input.pages,
			dpi: input.dpi,
			preferTextLayer: input.preferTextLayer,
			textLayerMinChars: input.textLayerMinChars,
			renderScanned: input.renderScannedDir !== undefined,
			engineBaseUrl: engineDirectory ? ocrEngineBaseUrl(engineDirectory) : null,
		}),
	);
	const dir = input.renderScannedDir;
	if (dir === undefined) return result;
	await mkdir(dir, { recursive: true });
	const pages = await Promise.all(
		result.pages.map(async ({ imagePng, ...page }) => {
			if (!imagePng) return page;
			const image = join(dir, `page-${page.page}.png`);
			await writeFile(image, Buffer.from(imagePng));
			return { ...page, image };
		}),
	);
	return { ...result, pages };
}

export async function runImageOcr(input: ImageOcrInput): Promise<PdfOcrResult> {
	return runImagesOcr({
		images: [{ imagePath: input.imagePath }],
		langs: input.langs,
		debug: input.debug,
		onProgress: input.onProgress,
		onLog: input.onLog,
	});
}

export async function runImagesOcr(input: ImagesOcrInput): Promise<PdfOcrResult> {
	if (input.images.length === 0) throw new Error("At least one OCR image is required");
	const engineDirectory = await resolveInstalledOcrEngineDirectory();
	if (!engineDirectory) throw new OcrEngineMissingError();
	const images = await Promise.all(
		input.images.map(async ({ imagePath }) => {
			const imageBytes = await readFile(imagePath);
			const bytes = imageBytes.buffer.slice(
				imageBytes.byteOffset,
				imageBytes.byteOffset + imageBytes.byteLength,
			) as ArrayBuffer;
			const ext = extname(imagePath).toLowerCase();
			const mime = IMAGE_EXT_MIME[ext];
			if (!mime) {
				throw new Error(
					`Unsupported image extension "${ext || "<none>"}". Supported: ${Object.keys(IMAGE_EXT_MIME).join(", ")}`,
				);
			}
			return { bytes, mime };
		}),
	);
	return runOcrInWindow({ debug: input.debug, onProgress: input.onProgress, onLog: input.onLog }, (sessionId) => ({
		sessionId,
		kind: "image",
		images,
		engineBaseUrl: ocrEngineBaseUrl(engineDirectory),
	}));
}
