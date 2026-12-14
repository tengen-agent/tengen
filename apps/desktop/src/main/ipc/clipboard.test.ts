import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	removeHandler: vi.fn(),
	write: vi.fn(async (_items: unknown[]) => {}),
	persistImageCache: vi.fn(async () => [
		{ path: "C:/cache/copied.png", format: "png", sizeBytes: 3, width: 1, height: 1 },
	]),
}));

vi.mock("electron", () => ({
	ClipboardItem: class {
		readonly types: string[];
		constructor(readonly data: Record<string, string | Blob>) {
			this.types = Object.keys(data);
		}
		async getType(type: string) {
			return new Blob([this.data[type]]);
		}
	},
	clipboard: {
		write: mocks.write,
		read: async () => mocks.write.mock.lastCall?.[0] ?? [],
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(channel, handler),
		removeHandler: mocks.removeHandler,
	},
	nativeImage: {
		createFromDataURL: (dataUrl: string) => ({
			isEmpty: () => false,
			toDataURL: () => dataUrl,
			toPNG: () => Buffer.from([1, 2, 3]),
		}),
	},
}));

vi.mock("node:fs/promises", () => ({ readFile: vi.fn(async () => Buffer.from([1, 2, 3])) }));
vi.mock("../image-cache/image-cache-service.js", () => ({
	persistImageCache: mocks.persistImageCache,
}));

const { registerClipboardIpc } = await import("./clipboard");

describe("clipboard IPC", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.removeHandler.mockClear();
		mocks.write.mockClear();
		mocks.persistImageCache.mockClear();
	});

	it("waits for the native image write and propagates failures", async () => {
		const teardown = registerClipboardIpc();
		mocks.write.mockRejectedValueOnce(new Error("clipboard busy"));
		await expect(
			mocks.handlers.get("tengen:clipboard:write-image")?.({}, "data:image/png;base64,AQID"),
		).rejects.toThrow("clipboard busy");
		teardown();
	});

	it("validates and forwards the rich user-message clipboard contract", async () => {
		const teardown = registerClipboardIpc();
		const handler = mocks.handlers.get("tengen:clipboard:write-user-message");
		expect(handler).toBeDefined();

		await expect(handler?.({}, { text: "hello", images: ["not-an-image"] })).rejects.toThrow(
			"Invalid user message clipboard request",
		);
		await handler?.({}, { text: "hello", images: [{ kind: "data-url", dataUrl: "data:image/png;base64,AQID" }] });
		expect(mocks.write).toHaveBeenCalledOnce();
		await expect(mocks.handlers.get("tengen:clipboard:paste-user-message")?.({}, "session-1")).resolves.toEqual({
			text: "hello",
			images: [{ path: "C:/cache/copied.png", format: "png", sizeBytes: 3, width: 1, height: 1 }],
		});
		expect(mocks.persistImageCache).toHaveBeenCalledWith("session-1", [
			expect.objectContaining({ data: "AQID", mimeType: "image/png" }),
		]);
		await expect(mocks.handlers.get("tengen:clipboard:paste-user-message")?.({}, "")).rejects.toThrow(
			"Invalid clipboard image cache session",
		);

		teardown();
		expect(mocks.removeHandler).toHaveBeenCalledWith("tengen:clipboard:write-user-message");
		expect(mocks.removeHandler).toHaveBeenCalledWith("tengen:clipboard:paste-user-message");
	});
});
