// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForCommittedPaint } from "./committed-paint";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("waitForCommittedPaint", () => {
	it("waits for two animation frames before releasing secondary work", async () => {
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		const barrier = waitForCommittedPaint();
		let result: string | undefined;
		void barrier.then((value) => {
			result = value;
		});

		frames.shift()?.(0);
		await Promise.resolve();
		expect(result).toBeUndefined();
		frames.shift()?.(16);

		await expect(barrier).resolves.toBe("painted");
	});

	it("does not wait for a paint when the window is hidden", async () => {
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		const requestFrame = vi.spyOn(window, "requestAnimationFrame");

		await expect(waitForCommittedPaint()).resolves.toBe("skipped-hidden");
		expect(requestFrame).not.toHaveBeenCalled();
	});

	it("does not let a timeout bypass a required visible paint", async () => {
		vi.useFakeTimers();
		try {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
			const frames: FrameRequestCallback[] = [];
			vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
				frames.push(callback);
				return frames.length;
			});
			const barrier = waitForCommittedPaint({ timeoutMs: null });
			let settled = false;
			void barrier.then(() => {
				settled = true;
			});

			await vi.advanceTimersByTimeAsync(1_000);
			expect(settled).toBe(false);

			frames.shift()?.(0);
			frames.shift()?.(16);
			await expect(barrier).resolves.toBe("painted");
		} finally {
			vi.useRealTimers();
		}
	});

	it("settles cleanly without throwing if fallback timeout fires after window teardown", async () => {
		vi.useFakeTimers();
		const originalWindow = globalThis.window;
		try {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
			vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);

			const barrier = waitForCommittedPaint({ timeoutMs: 50 });
			vi.stubGlobal("window", undefined);

			await vi.advanceTimersByTimeAsync(50);
			await expect(barrier).resolves.toBe("timeout");
		} finally {
			vi.stubGlobal("window", originalWindow);
			vi.useRealTimers();
		}
	});

	it("settles cleanly without throwing if first animation frame fires after window teardown", async () => {
		vi.useFakeTimers();
		const originalWindow = globalThis.window;
		try {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
			const frames: FrameRequestCallback[] = [];
			vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
				frames.push(callback);
				return frames.length;
			});

			const barrier = waitForCommittedPaint({ timeoutMs: 50 });
			vi.stubGlobal("window", undefined);

			frames.shift()?.(0);
			await expect(barrier).resolves.toBe("timeout");
		} finally {
			vi.stubGlobal("window", originalWindow);
			vi.useRealTimers();
		}
	});

	it("cancels pending timeout and animation frame when aborted", async () => {
		vi.useFakeTimers();
		try {
			vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
			const cancelledFrames: number[] = [];
			vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
				cancelledFrames.push(id);
			});
			vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 42);
			const controller = new AbortController();

			const barrier = waitForCommittedPaint({ timeoutMs: 100, signal: controller.signal });
			expect(vi.getTimerCount()).toBe(1);
			controller.abort();

			await expect(barrier).resolves.toBe("timeout");
			expect(vi.getTimerCount()).toBe(0);
			expect(cancelledFrames).toEqual([42]);
		} finally {
			vi.useRealTimers();
		}
	});
});
