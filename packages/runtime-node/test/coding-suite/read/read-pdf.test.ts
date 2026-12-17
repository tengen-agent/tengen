import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { link, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createNodeFileReadSession,
	createReadTool,
	type DesktopCommandPort,
	type DesktopCommandResult,
	type ReadToolInput,
} from "../../../src/coding/index.js";

const PNG_BYTES = Buffer.from("iVBORw0KGgo=", "base64");

interface FakeDesktop extends DesktopCommandPort {
	readonly calls: string[][];
}

/** Stands in for `Tengen.exe --ocr-pdf ... --render-scanned`: pages in `scanned` become PNG files. */
function createFakeDesktop(options: {
	totalPages: number;
	scanned?: readonly number[];
	textOf?: (page: number) => string;
	locate?: () => Promise<{ path: string }>;
	onRun?: (signal: AbortSignal | undefined) => Promise<void>;
	failure?: string;
}): FakeDesktop {
	const calls: string[][] = [];
	return {
		calls,
		locate: options.locate ?? (async () => ({ path: "/fake/Tengen" })),
		async run(_executable, args, runOptions): Promise<DesktopCommandResult> {
			calls.push([...args]);
			await options.onRun?.(runOptions.signal);
			const arg = (name: string) => args[args.indexOf(name) + 1];
			if (options.failure) {
				return {
					code: 4,
					stderr: "",
					stdout: JSON.stringify({ ok: false, error: { code: "X", message: options.failure } }),
				};
			}
			const [first, last] = arg("--pages").split("-").map(Number);
			const imageDir = arg("--render-scanned");
			mkdirSync(imageDir, { recursive: true });
			const pages = [];
			for (let page = first; page <= Math.min(last, options.totalPages); page++) {
				if (options.scanned?.includes(page)) {
					const image = join(imageDir, `page-${page}.png`);
					writeFileSync(image, PNG_BYTES);
					pages.push({ page, source: "image", text: "", width: 10, height: 10, image });
				} else {
					const text = options.textOf?.(page) ?? `text of page ${page}`;
					pages.push({ page, source: "text-layer", text, width: 10, height: 10 });
				}
			}
			const output = arg("--output");
			writeFileSync(output, JSON.stringify({ version: 1, meta: { totalPages: options.totalPages }, pages }));
			return { code: 0, stderr: "", stdout: `${JSON.stringify({ ok: true, output })}\n` };
		},
	};
}

describe("read PDF branch", () => {
	let dir: string;
	let tempRoot: string;
	let pdfPath: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "read-pdf-test-"));
		tempRoot = join(dir, "tmp");
		mkdirSync(tempRoot);
		pdfPath = join(dir, "doc.pdf");
		writeFileSync(pdfPath, "%PDF-1.7\nfake");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function createTool(desktop: DesktopCommandPort | undefined) {
		return createReadTool(dir, {
			desktop,
			pdfTempDirectory: tempRoot,
			imageProcessor: {
				async resize(buffer, mimeType) {
					return {
						data: buffer.toString("base64"),
						mimeType,
						originalWidth: 10,
						originalHeight: 10,
						width: 10,
						height: 10,
						wasResized: false,
					};
				},
			},
		});
	}

	function run(
		tool: ReturnType<typeof createTool>,
		input: Partial<ReadToolInput>,
		signal: AbortSignal = new AbortController().signal,
	) {
		return tool.execute({
			sessionId: "s",
			turnId: "t",
			toolCallId: "c",
			input: { path: pdfPath, ...input },
			signal,
		});
	}

	const textOf = (result: Awaited<ReturnType<typeof run>>) =>
		result.content.map((part) => (part.type === "text" ? part.text : `<${part.type}>`)).join("\n");

	it("PDF 渲染占用本会话资源直到清理结束，排队的读取可取消", async () => {
		const session = createNodeFileReadSession({ cwd: dir, sessionId: "s" });
		let markStarted!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const finish = new Promise<void>((resolve) => {
			release = resolve;
		});
		const desktop = createFakeDesktop({
			totalPages: 1,
			async onRun() {
				if (desktop.calls.length === 4) markStarted();
				await finish;
			},
		});
		const tool = createReadTool(dir, { ...session.fullAccess, desktop, pdfTempDirectory: tempRoot });
		const active = Promise.all(Array.from({ length: 4 }, () => run(tool, {})));
		const controller = new AbortController();
		try {
			await started;
			const queued = Array.from({ length: 17 }, () => session.prepareRead(pdfPath, dir, "s", controller.signal));
			try {
				await expect(Promise.race(queued)).rejects.toMatchObject({ details: { code: "read_busy" } });
			} finally {
				controller.abort();
				await Promise.allSettled(queued);
			}
		} finally {
			release();
			await active;
			session.dispose();
		}
		expect(readdirSync(tempRoot)).toEqual([]);
	});

	it("渲染期间失去沙箱许可时不交付页面", async () => {
		const session = createNodeFileReadSession({ cwd: dir, sessionId: "s" });
		let allowed = true;
		const desktop = createFakeDesktop({
			totalPages: 1,
			async onRun() {
				allowed = false;
			},
		});
		const tool = createReadTool(dir, { ...session.sandbox, desktop, pdfTempDirectory: tempRoot });
		try {
			const prepared = await session.prepareRead(pdfPath, dir, "s", new AbortController().signal);
			await expect(
				prepared.run(
					() => run(tool, {}),
					() => allowed,
				),
			).rejects.toMatchObject({
				details: { code: "read_permission_denied" },
			});
			expect(desktop.calls).toHaveLength(1);
			expect(readdirSync(tempRoot)).toEqual([]);
		} finally {
			session.dispose();
		}
	});

	it("returns the first 10 pages by default with a footer for the rest", async () => {
		const desktop = createFakeDesktop({ totalPages: 25 });
		const text = textOf(await run(createTool(desktop), {}));
		expect(desktop.calls[0]).toContain("1-10");
		expect(text).toContain("--- Page 1 ---\ntext of page 1");
		expect(text).toContain("--- Page 10 ---");
		expect(text).not.toContain("--- Page 11 ---");
		expect(text).toContain('[Showing pages 1-10 of 25. Use pages="11-20" to read more');
	});

	it("shows no footer when the whole PDF fits", async () => {
		const text = textOf(await run(createTool(createFakeDesktop({ totalPages: 2 })), {}));
		expect(text).toContain("--- Page 2 ---");
		expect(text).not.toContain("[Showing");
	});

	it("reads a requested page and range, detecting PDFs by magic without the extension", async () => {
		const desktop = createFakeDesktop({ totalPages: 9 });
		const noExtension = join(dir, "attachment");
		writeFileSync(noExtension, "%PDF-1.4\nbody");
		const text = textOf(await run(createTool(desktop), { path: noExtension, pages: "3-4" }));
		expect(desktop.calls[0]).toContain("3-4");
		expect(text).toContain("--- Page 3 ---");
		expect(text).toContain("--- Page 4 ---");
		expect(text).toContain('Use pages="5-9"');
		const single = textOf(await run(createTool(desktop), { pages: "9" }));
		expect(desktop.calls[1]).toContain("9-9");
		expect(single).toContain("--- Page 9 ---");
	});

	it("returns scanned pages as images through the image pipeline", async () => {
		const result = await run(createTool(createFakeDesktop({ totalPages: 3, scanned: [2] })), {});
		const kinds = result.content.map((part) => part.type);
		expect(kinds).toEqual(["text", "text", "image", "text"]);
		expect(textOf(result)).toContain("--- Page 2 (scanned, image follows) ---\n<image>\n--- Page 3 ---");
		const image = result.content.find((part) => part.type === "image");
		expect(image).toMatchObject({ mimeType: "image/png", data: PNG_BYTES.toString("base64") });
	});

	it.each(["output", "page", "symlink", "hardlink"])(
		"refuses a PDF %s outside the invocation's private outputs",
		async (kind) => {
			const foreign = join(dir, "unrelated.png");
			await writeFile(foreign, PNG_BYTES);
			const desktop: DesktopCommandPort = {
				locate: async () => ({ path: "/fake/Tengen" }),
				async run(_executable, args) {
					const output = kind === "output" ? join(dir, "other.json") : args[args.indexOf("--output") + 1];
					const pages = args[args.indexOf("--render-scanned") + 1];
					mkdirSync(pages, { recursive: true });
					const image = kind === "page" ? foreign : join(pages, "page-1.png");
					if (kind === "symlink") await symlink(foreign, image);
					if (kind === "hardlink") await link(foreign, image);
					if (kind === "output") await writeFile(image, PNG_BYTES);
					await writeFile(
						output,
						JSON.stringify({
							version: 1,
							meta: { totalPages: 1 },
							pages: [{ page: 1, source: "image", text: "", width: 1, height: 1, image }],
						}),
					);
					return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, output }) };
				},
			};
			await expect(run(createTool(desktop), {})).rejects.toMatchObject({
				details: { code: "read_pdf_failed", retryable: false },
			});
			expect(readdirSync(tempRoot)).toEqual([]);
			expect(await readFile(foreign)).toEqual(PNG_BYTES);
		},
	);

	it("rejects bad or oversized pages arguments with actionable errors", async () => {
		const desktop = createFakeDesktop({ totalPages: 50 });
		const tool = createTool(desktop);
		await expect(run(tool, { pages: "abc" })).rejects.toThrow('Invalid pages "abc"');
		await expect(run(tool, { pages: "5-2" })).rejects.toThrow("Invalid pages");
		await expect(run(tool, { pages: "0" })).rejects.toThrow("Invalid pages");
		await expect(run(tool, { pages: "1-21" })).rejects.toThrow("at most 20 pages");
		expect(desktop.calls).toHaveLength(0);
		expect(textOf(await run(tool, { pages: "1-20" }))).toContain("--- Page 20 ---");
	});

	it("reports out-of-range pages against the real page count", async () => {
		const tool = createTool(createFakeDesktop({ totalPages: 7 }));
		await expect(run(tool, { pages: "8" })).rejects.toThrow("the PDF has 7 pages");
		await expect(run(tool, { pages: "5-9" })).rejects.toThrow("Pages 5-9 are out of range: the PDF has 7 pages");
	});

	it("rejects offset and limit, pointing at pages", async () => {
		const desktop = createFakeDesktop({ totalPages: 3 });
		await expect(run(createTool(desktop), { offset: 2 })).rejects.toThrow("Use `pages` instead");
		await expect(run(createTool(desktop), { limit: 5 })).rejects.toThrow("Use `pages` instead");
		expect(desktop.calls).toHaveLength(0);
	});

	it("rejects pages for non-PDF files", async () => {
		const txt = join(dir, "a.txt");
		writeFileSync(txt, "hello");
		await expect(run(createTool(undefined), { path: txt, pages: "1" })).rejects.toThrow("only applies to PDF");
	});

	it("explains that Tengen Desktop is required when it cannot be located or is not injected", async () => {
		const missing = createFakeDesktop({
			totalPages: 1,
			locate: async () => {
				throw new Error("Tengen Desktop executable not found.");
			},
		});
		const message = "Reading PDF files requires Tengen Desktop, which was not found.";
		await expect(run(createTool(missing), {})).rejects.toThrow(message);
		await expect(run(createTool(undefined), {})).rejects.toThrow(message);
		expect(readdirSync(tempRoot)).toEqual([]);
	});

	it("surfaces a desktop failure and still removes the temp directory", async () => {
		const desktop = createFakeDesktop({ totalPages: 1, failure: "password required" });
		await expect(run(createTool(desktop), {})).rejects.toThrow("Failed to read PDF: password required");
		expect(readdirSync(tempRoot)).toEqual([]);
	});

	it("removes the temp directory after success and holds PDF bytes only inside it", async () => {
		let inputExistedDuringRun = false;
		const desktop = createFakeDesktop({
			totalPages: 1,
			scanned: [1],
			onRun: async () => {
				inputExistedDuringRun = readdirSync(tempRoot).length === 1;
			},
		});
		await run(createTool(desktop), {});
		expect(inputExistedDuringRun).toBe(true);
		expect(readdirSync(tempRoot)).toEqual([]);
		expect(existsSync(pdfPath)).toBe(true);
	});

	it("honours abort, cleaning up once the desktop command returns", async () => {
		const controller = new AbortController();
		const desktop = createFakeDesktop({
			totalPages: 2,
			onRun: async (signal) => {
				controller.abort();
				expect(signal?.aborted).toBe(true);
			},
		});
		await expect(run(createTool(desktop), {}, controller.signal)).rejects.toThrow("Operation aborted");
		await waitUntil(() => readdirSync(tempRoot).length === 0);
		expect(readdirSync(tempRoot)).toEqual([]);
	});

	it("keeps text within the result size limit and says where to continue", async () => {
		const big = "x".repeat(30 * 1024);
		const desktop = createFakeDesktop({ totalPages: 5, textOf: () => big });
		const text = textOf(await run(createTool(desktop), {}));
		expect(Buffer.byteLength(text, "utf8")).toBeLessThan(60 * 1024);
		expect(text).toContain("--- Page 1 ---");
		expect(text).toContain("truncated");
		expect(text).toMatch(/Use pages="3"/);
	});

	it("leaves the file readable through the plain path when it is not a PDF", async () => {
		const txt = join(dir, "plain.txt");
		writeFileSync(txt, "line one");
		const result = await run(createTool(undefined), { path: txt });
		expect(textOf(result)).toContain("line one");
		expect((await readFile(txt, "utf8")).length).toBeGreaterThan(0);
	});
});

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
}
