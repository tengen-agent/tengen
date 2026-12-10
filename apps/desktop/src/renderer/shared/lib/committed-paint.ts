export type PaintBarrierResult = "painted" | "skipped-hidden" | "timeout";

export interface CommittedPaintOptions {
	/** Set to `null` when secondary work must never bypass a visible paint. */
	timeoutMs?: number | null;
	/** Cancels pending animation frame and fallback timeout when the caller unmounts. */
	signal?: AbortSignal;
}

/**
 * Let React commit and the browser present the current UI before starting
 * secondary work that can contend for the renderer or main-process event loop.
 */
export function waitForCommittedPaint({
	timeoutMs = 100,
	signal,
}: CommittedPaintOptions = {}): Promise<PaintBarrierResult> {
	if (signal?.aborted) return Promise.resolve("timeout");
	if (typeof window === "undefined" || typeof document === "undefined") {
		return Promise.resolve("timeout");
	}
	if (document.visibilityState === "hidden") return Promise.resolve("skipped-hidden");
	if (typeof window.requestAnimationFrame !== "function") {
		return new Promise((resolve) => {
			let settled = false;
			let timeoutId: number | null = null;
			const onAbort = (): void => finish();
			const finish = (): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				if (timeoutId !== null) {
					const pendingTimeout = timeoutId;
					timeoutId = null;
					if (typeof window !== "undefined") window.clearTimeout(pendingTimeout);
					else clearTimeout(pendingTimeout);
				}
				resolve("timeout");
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			timeoutId = window.setTimeout(() => {
				timeoutId = null;
				finish();
			}, 0);
		});
	}
	return new Promise((resolve) => {
		let settled = false;
		let frameId: number | null = null;
		let timeoutId: number | null = null;
		const onAbort = (): void => finish("timeout");
		const finish = (result: PaintBarrierResult): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			if (timeoutId !== null) {
				const pendingTimeout = timeoutId;
				timeoutId = null;
				if (typeof window !== "undefined") window.clearTimeout(pendingTimeout);
				else clearTimeout(pendingTimeout);
			}
			if (frameId !== null) {
				const pendingFrame = frameId;
				frameId = null;
				if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
					window.cancelAnimationFrame(pendingFrame);
				}
			}
			resolve(result);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		timeoutId =
			timeoutMs === null
				? null
				: window.setTimeout(() => {
						timeoutId = null;
						finish("timeout");
					}, timeoutMs);
		frameId = window.requestAnimationFrame(() => {
			frameId = null;
			if (settled) return;
			// 测试环境 teardown 或窗口关闭后 global window 可能已卸载，不能再访问 window.requestAnimationFrame。
			if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
				finish("timeout");
				return;
			}
			frameId = window.requestAnimationFrame(() => {
				frameId = null;
				finish("painted");
			});
		});
	});
}
