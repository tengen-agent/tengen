import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clipboard = vi.hoisted(() => ({
	writeText: vi.fn<(text: string) => Promise<void>>(),
	readText: vi.fn<() => Promise<string>>(),
	clear: vi.fn(),
}));
vi.mock("electron", () => ({ clipboard }));
vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn() }) }));

describe("API key clipboard", () => {
	let text: string;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.resetModules();
		text = "";
		clipboard.writeText.mockImplementation(async (value) => {
			text = value;
		});
		clipboard.readText.mockImplementation(async () => text);
		clipboard.clear.mockImplementation(() => {
			text = "";
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("refreshes the expiry after another copy and preserves external text", async () => {
		const { copyApiKey } = await import("./api-key-clipboard.js");
		await copyApiKey("first");
		await vi.advanceTimersByTimeAsync(20_000);
		await copyApiKey("second");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(text).toBe("second");
		await vi.advanceTimersByTimeAsync(20_000);
		expect(text).toBe("");
		await copyApiKey("third");
		text = "user text";
		await vi.advanceTimersByTimeAsync(30_000);
		expect(text).toBe("user text");
	});

	it("serializes copies behind an in-flight read and drains on shutdown", async () => {
		const { copyApiKey, shutdownApiKeyClipboard } = await import("./api-key-clipboard.js");
		await copyApiKey("first");
		let resolveRead!: (value: string) => void;
		clipboard.readText.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRead = resolve;
				}),
		);
		await vi.advanceTimersByTimeAsync(30_000);
		const second = copyApiKey("second");
		resolveRead("first");
		await second;
		expect(text).toBe("second");
		await shutdownApiKeyClipboard();
		expect(text).toBe("");
		expect(vi.getTimerCount()).toBe(0);
		await expect(copyApiKey("late")).rejects.toThrow("shutting down");
	});

	it("does not report a failed copy as successful or cancel the previous expiry", async () => {
		const { copyApiKey } = await import("./api-key-clipboard.js");
		await copyApiKey("first");
		clipboard.writeText.mockRejectedValueOnce(new Error("busy"));
		await expect(copyApiKey("second")).rejects.toThrow("busy");
		await vi.advanceTimersByTimeAsync(30_000);
		expect(text).toBe("");
	});
});
