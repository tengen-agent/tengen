import type * as Fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { OCR_RUNNER_CHANNELS, type OcrStartPayload } from "../../shared/ocr-runner-protocol.js";
import type * as OcrCommand from "./ocr-command.js";

const boundary = vi.hoisted(() => ({
	stdout: [] as string[],
	stderr: [] as string[],
	payloads: [] as OcrStartPayload[],
}));
vi.mock("node:fs", async (load) => ({
	...(await load<typeof Fs>()),
	writeSync: (fd: number, value: string) => (fd === 1 ? boundary.stdout : boundary.stderr).push(value),
}));
vi.mock("electron", async () => {
	const { EventEmitter } = await import("node:events");
	const ipcMain = new EventEmitter();
	class BrowserWindow {
		readonly webContents = Object.assign(new EventEmitter(), {
			setWindowOpenHandler: () => undefined,
			send: (_channel: string, payload: OcrStartPayload) => {
				boundary.payloads.push(payload);
				if (payload.kind !== "pdf" || !payload.renderScanned) {
					ipcMain.emit(
						OCR_RUNNER_CHANNELS.ERROR,
						{ sender: this.webContents },
						{
							sessionId: payload.sessionId,
							code: "OCR_ENGINE_MISSING",
							message: "OCR_ENGINE_MISSING",
						},
					);
					return;
				}
				ipcMain.emit(
					OCR_RUNNER_CHANNELS.DONE,
					{ sender: this.webContents },
					{
						sessionId: payload.sessionId,
						result: {
							engine: "pdf-fixture",
							totalPages: 2,
							pages: [
								{ page: 1, width: 100, height: 100, source: "text-layer", text: "PDF fixture" },
								{
									page: 2,
									width: 100,
									height: 100,
									source: "image",
									text: "",
									imagePng: new Uint8Array([1, 2]).buffer,
								},
							],
						},
					},
				);
			},
		});
		async loadURL(value: string): Promise<void> {
			const sessionId = new URL(value).searchParams.get("sessionId");
			ipcMain.emit(OCR_RUNNER_CHANNELS.READY, { sender: this.webContents }, { sessionId });
		}
		isDestroyed(): boolean {
			return false;
		}
		close(): void {}
	}
	return { BrowserWindow, ipcMain, app: { isPackaged: false, getSystemLocale: () => "en-US" } };
});

let dir: string | undefined;
let ocrCommand: typeof OcrCommand;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "tengen-ocr-cli-"));
	vi.stubEnv("TENGEN_HOME", dir);
	await writeFile(join(dir, "desktop-config.json"), JSON.stringify({ language: "en" }));
	ocrCommand = await import("./ocr-command.js");
});

afterAll(async () => {
	vi.unstubAllEnvs();
	if (dir) await rm(dir, { recursive: true, force: true });
});

it("points image and scanned-PDF OCR users to settings without breaking the agent's PDF read path", async () => {
	if (!dir) throw new Error("Expected an isolated OCR test directory");
	const { parseOcrCliCommand, runOcrCliCommand } = ocrCommand;
	const input = join(dir, "source.pdf");
	const output = join(dir, "result.json");
	const images = join(dir, "pages");
	await writeFile(input, "PDF fixture input");
	await writeFile(join(dir, "source.png"), "image input");
	const run = (flag: string, path: string, ...flags: string[]) => {
		const command = parseOcrCliCommand([flag, path, "--output", output, ...flags]);
		if (!command) throw new Error("Expected an OCR command");
		return runOcrCliCommand(command);
	};

	await expect(run("--ocr-img", join(dir, "source.png"))).resolves.toBe(5);
	expect(boundary.payloads).toEqual([]);
	expect(JSON.parse(boundary.stdout[0])).toMatchObject({
		ok: false,
		error: {
			code: "OCR_ENGINE_MISSING",
			message: expect.stringContaining("Settings"),
		},
	});
	await expect(run("--ocr-pdf", input)).resolves.toBe(5);
	expect(JSON.parse(boundary.stdout[1])).toMatchObject({ ok: false, error: { code: "OCR_ENGINE_MISSING" } });

	await expect(run("--ocr-pdf", input, "--render-scanned", images)).resolves.toBe(0);
	expect(boundary.payloads.at(-1)).toMatchObject({ kind: "pdf", renderScanned: true, engineBaseUrl: null });
	expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({
		pages: [
			{ source: "text-layer", text: "PDF fixture" },
			{ source: "image", image: join(images, "page-2.png") },
		],
	});
	await expect(readFile(join(images, "page-2.png"))).resolves.toEqual(Buffer.from([1, 2]));
});
