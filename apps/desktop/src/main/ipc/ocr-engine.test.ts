import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcRenderer, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import type { OcrEngineState } from "../../preload/api-types/ocr-engine.js";
import { createOcrEngineApi, OCR_ENGINE_CHANNELS } from "../../preload/apis/ocr-engine.js";
import { PLUGIN_OCR_CHANNELS } from "../../shared/plugin-ipc.js";
import { getDesktopOcrService, registerDesktopOcrProviders } from "../capabilities/ocr-providers.js";
import { createOcrEngineManager, resolveInstalledOcrEngineDirectory } from "../ocr/ocr-engine.js";
import { PP_OCRV5_DESCRIPTOR } from "../ocr/ppocrv5-provider.js";
import { registerOcrEngineIpc } from "./ocr-engine.js";

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const electron = vi.hoisted(() => ({
	handlers: new Map<string, Handler>(),
	windows: [] as Array<{ isDestroyed(): boolean; webContents: unknown }>,
}));

vi.mock("electron", () => ({
	BrowserWindow: { getAllWindows: () => electron.windows },
	ipcMain: {
		handle: (channel: string, handler: Handler) => electron.handlers.set(channel, handler),
		removeHandler: (channel: string) => electron.handlers.delete(channel),
	},
}));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn() }) }));

it("enables built-in OCR after an explicit settings download and disables it after removal", async () => {
	const root = await mkdtemp(join(tmpdir(), "tengen-ocr-ipc-"));
	const bytes = Buffer.from("verified engine fixture");
	const name = "engine.wasm";
	const url = "https://example.test/engine.wasm";
	const definition = {
		id: "test-ocr",
		onnxruntimeWebVersion: "0.0.0",
		files: [{ name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), urls: [url] }],
	};
	const requests: string[] = [];
	const engine = createOcrEngineManager({
		root,
		engine: definition,
		fetch: async (requestedUrl) => {
			requests.push(requestedUrl);
			return new Response(bytes);
		},
	});
	const listeners = new Map<string, Handler>();
	const channels: string[] = [];
	const webContents = {
		id: 1,
		isDestroyed: () => false,
		send: (channel: string, data: unknown) => {
			channels.push(channel);
			listeners.get(channel)?.({}, data);
		},
	};
	electron.windows.push({ isDestroyed: () => false, webContents });
	const providers = registerDesktopOcrProviders(engine);
	const teardown = registerOcrEngineIpc(webContents as unknown as WebContents, engine);
	const top = {
		get top() {
			return top;
		},
	};
	const renderer = (id: number, senderFrame: { top: unknown } | null = top) => ({
		invoke: async (channel: string, ...args: unknown[]) => {
			const handler = electron.handlers.get(channel);
			if (!handler) throw new Error(`No handler for ${channel}`);
			return handler({ sender: { id }, senderFrame }, ...args);
		},
		on: (channel: string, handler: Handler) => listeners.set(channel, handler),
		removeListener: (channel: string) => listeners.delete(channel),
	});
	const mainRenderer = renderer(1);
	const api = createOcrEngineApi(mainRenderer as unknown as IpcRenderer).ocrEngine;
	const updates: OcrEngineState[] = [];
	const unsubscribe = api.onStateChange((state) => updates.push(state));
	try {
		await expect(api.getState()).resolves.toMatchObject({ phase: "not-installed", totalBytes: bytes.length });
		expect(getDesktopOcrService().listProviders()).toEqual([]);
		const external = renderer(2);
		const subframe = renderer(1, { top });
		await expect(external.invoke(OCR_ENGINE_CHANNELS.INSTALL)).rejects.toThrow("Unauthorized");
		await expect(subframe.invoke(OCR_ENGINE_CHANNELS.REMOVE)).rejects.toThrow("Unauthorized");
		await expect(renderer(1, null).invoke(OCR_ENGINE_CHANNELS.INSTALL)).rejects.toThrow("Unauthorized");
		expect(requests).toEqual([]);

		// Renderer arguments cannot override the source or the installation directory.
		await expect(
			mainRenderer.invoke(OCR_ENGINE_CHANNELS.INSTALL, "https://invalid.test", root),
		).resolves.toMatchObject({
			phase: "ready",
		});
		expect(requests).toEqual([url]);
		expect(updates.map(({ phase }) => phase)).toEqual(expect.arrayContaining(["downloading", "ready"]));
		expect(
			getDesktopOcrService()
				.listProviders()
				.map(({ id }) => id),
		).toEqual([PP_OCRV5_DESCRIPTOR.id]);
		await expect(resolveInstalledOcrEngineDirectory(root, definition)).resolves.toBe(join(root, definition.id));
		await expect(readFile(join(root, definition.id, name))).resolves.toEqual(bytes);
		await expect(api.install()).resolves.toMatchObject({ phase: "ready" });
		expect(requests).toEqual([url]);

		await expect(api.remove()).resolves.toMatchObject({ phase: "not-installed" });
		expect(getDesktopOcrService().listProviders()).toEqual([]);
		expect(updates.at(-1)?.phase).toBe("not-installed");
		await expect(resolveInstalledOcrEngineDirectory(root, definition)).resolves.toBeNull();
		expect(channels.filter((channel) => channel === PLUGIN_OCR_CHANNELS.CHANGED)).toHaveLength(2);
	} finally {
		unsubscribe();
		teardown();
		providers.dispose();
		engine.dispose();
		electron.windows.length = 0;
		await rm(root, { recursive: true, force: true });
	}
});
