// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import type { VirtuosoHandle } from "react-virtuoso";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useMessageFeedScrollModel } from "./useMessageFeedScrollModel";

/** 跑完挂载时排队的帧（时间递增，跟随循环能自然停下）；有上限，防止循环不收敛时卡死测试。 */
function drainFrames(frames: FrameRequestCallback[]): void {
	let now = 0;
	for (let guard = 0; frames.length > 0; guard++) {
		if (guard > 200) throw new Error("animation frames did not settle");
		const frame = frames.shift();
		act(() => frame?.(now));
		now += 16;
	}
}

describe("useMessageFeedScrollModel", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("stops the follow loop once the viewport is already at the bottom", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);

		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: true,
				items: [{ id: "message-1" }],
				resetKey: "feed-1",
			}),
		);
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, value: 1000 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 600 },
		});

		act(() => result.current.scrollerRef(element));
		act(() => result.current.onAtBottomChange(true));
		expect(frames).toHaveLength(1);

		act(() => frames.shift()?.(0));

		expect(frames).toHaveLength(0);
	});

	it("coalesces resize-follow corrections into one animation frame", () => {
		const frames: FrameRequestCallback[] = [];
		let notifyResize: (() => void) | undefined;
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(callback: () => void) {
					notifyResize = callback;
				}
				observe() {}
				disconnect() {}
			},
		);

		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-1",
			}),
		);
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, value: 1200 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 600 },
		});

		act(() => result.current.scrollerRef(element));
		frames.splice(0);
		act(() => {
			notifyResize?.();
			notifyResize?.();
		});

		expect(frames).toHaveLength(1);
		expect(element.scrollTop).toBe(600);

		act(() => frames.shift()?.(0));

		expect(element.scrollTop).toBe(800);
	});

	it("restores a reader to the first visible message after reopening at another width", () => {
		vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
		const items = Array.from({ length: 10 }, (_, index) => ({ id: `message-${index}` }));
		const setup = () => renderHook(() => useMessageFeedScrollModel({
			active: false,
			items,
			resetKey: "item-anchor-after-resize",
			rememberVisibleItem: true,
		}));
		const feed = setup();
		const scroller = document.createElement("div");
		scroller.dataset.virtuosoScroller = "true";
		scroller.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
		for (const [index, top] of [[1, 0], [2, 60], [3, 140]]) {
			const row = document.createElement("div");
			row.dataset.itemIndex = String(index);
			row.dataset.index = String(index);
			row.getBoundingClientRect = () => new DOMRect(0, top, 600, 80);
			scroller.append(row);
		}
		act(() => feed.result.current.scrollerRef(scroller));
		act(() => {
			scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
			scroller.dispatchEvent(new Event("scrollend"));
		});
		feed.unmount();
		const reopened = setup();
		expect(reopened.result.current.initialTopMostItemIndex).toEqual({ index: 2, align: "start" });
		expect(reopened.result.current.restoreStateFrom).toBeUndefined();
		expect(reopened.result.current.followOutput).toBe(false);
	});

	it("anchors a tall message by key across inserts, but never restores a replaced branch by index", () => {
		vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
		const setup = (items: string[], measurementWidth = 600) => renderHook(() => useMessageFeedScrollModel({
			measurementWidth,
			active: false, items, resetKey: "long-reader", rememberVisibleItem: true, getItemKey: item => item,
		}));
		const view = setup(["a", "reading", "b"]);
		const scroller = document.createElement("div");
		scroller.dataset.virtuosoScroller = "true";
		scroller.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
		const row = document.createElement("div");
		row.dataset.itemIndex = "1";
		row.dataset.index = "1";
		row.getBoundingClientRect = () => new DOMRect(0, -360, 600, 1800);
		scroller.append(row);
		act(() => view.result.current.scrollerRef(scroller));
		act(() => {
			scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
			scroller.dispatchEvent(new Event("scrollend"));
		});
		view.unmount();
		const expanded = setup(["earlier", "a", "reading", "b", "new reply"]);
		expect(expanded.result.current.initialTopMostItemIndex).toEqual({ index: 2, align: "start", offset: 460 });
		expect(expanded.result.current.followOutput).toBe(false);
		expanded.unmount();
		const resized = setup(["a", "reading", "b"], 800);
		expect(resized.result.current.initialTopMostItemIndex).toEqual({ index: 1, align: "start" });
		resized.unmount();
		const replaced = setup(["a", "different", "b"]);
		expect(replaced.result.current.initialTopMostItemIndex).toEqual({ index: "LAST", align: "end" });
	});

	it("coalesces repeated virtual height corrections while reading history into one layout read per frame", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
		vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
		const { result } = renderHook(() => useMessageFeedScrollModel({ active: false, items: [1, 2], resetKey: "layout-reads" }));
		const scroller = document.createElement("div");
		let reads = 0;
		Object.defineProperty(scroller, "scrollHeight", { get: () => { reads++; return 2500; } });
		act(() => result.current.scrollerRef(scroller));
		act(() => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 })));
		drainFrames(frames);
		reads = 0;
		act(() => { for (let i = 0; i < 50; i++) result.current.onTotalListHeightChange(2450 + i); });
		expect(reads).toBe(0);
		drainFrames(frames);
		expect(reads).toBe(1);
		expect(result.current.showScrollToBottom).toBe(true);
		expect(scroller.scrollTop).toBe(0);
	});

	it("navigates an arbitrary feed item model without a chat message dependency", () => {
		const scrollToIndex = vi.fn();
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ logicalKey: "event-1" }],
				resetKey: "feed-1",
				getItemKey: (item) => item.logicalKey,
			}),
		);
		(result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			scrollToIndex,
		} as unknown as VirtuosoHandle;

		act(() => result.current.scrollToItem(3));

		expect(scrollToIndex).toHaveBeenCalledWith({ index: 3, align: "start", behavior: "smooth" });
		expect(result.current.followOutput).toBe(false);
	});

	it("resolves an initial target through a scenario-provided logical key", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		const scrollToIndex = vi.fn();
		const onInitialTargetHandled = vi.fn();
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ logicalKey: "first" }, { logicalKey: "target" }],
				resetKey: "feed-1",
				initialTargetKey: "target",
				getItemKey: (item) => item.logicalKey,
				onInitialTargetHandled,
			}),
		);
		(result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			scrollToIndex,
		} as unknown as VirtuosoHandle;

		act(() => {
			for (const callback of frames.splice(0)) callback(0);
		});

		expect(onInitialTargetHandled).toHaveBeenCalledOnce();
		expect(scrollToIndex).toHaveBeenCalledWith({ index: 1, align: "center", behavior: "smooth" });
	});

	it("stops following the tail when the user starts browsing history", () => {
		vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-1",
			}),
		);
		const element = document.createElement("div");

		act(() => result.current.scrollerRef(element));

		expect(result.current.followOutput).toBe("auto");

		act(() => element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));

		expect(result.current.followOutput).toBe(false);

		act(() => result.current.onAtBottomChange(true));

		expect(result.current.followOutput).toBe(false);

		act(() => element.dispatchEvent(new Event("scrollend")));

		expect(result.current.followOutput).toBe(false);
	});

	it("re-enables tail following only after the user scrolls downward to the bottom", () => {
		vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-return-bottom",
			}),
		);
		const element = document.createElement("div");

		act(() => result.current.scrollerRef(element));
		act(() => element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));
		act(() => result.current.onAtBottomChange(true));
		expect(result.current.followOutput).toBe(false);

		act(() => element.dispatchEvent(new WheelEvent("wheel", { deltaY: 1 })));
		act(() => result.current.onAtBottomChange(true));

		expect(result.current.followOutput).toBe("auto");
	});

	it("shows the bottom shortcut only when the viewport is more than 500px from the tail", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-bottom-shortcut",
				initialTargetKey: "history",
			}),
		);
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, value: 1400 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 500 },
		});

		act(() => result.current.scrollerRef(element));
		act(() => element.dispatchEvent(new Event("scroll")));
		act(() => frames.shift()?.(0));
		expect(result.current.showScrollToBottom).toBe(false);

		element.scrollTop = 499;
		act(() => element.dispatchEvent(new Event("scroll")));
		act(() => frames.shift()?.(0));
		expect(result.current.showScrollToBottom).toBe(true);

		element.scrollTop = 501;
		act(() => element.dispatchEvent(new Event("scroll")));
		act(() => frames.shift()?.(0));
		expect(result.current.showScrollToBottom).toBe(false);
	});

	it("returns to the tail and resumes streaming follow from the bottom shortcut", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: true,
				items: [{ id: "message-1" }],
				resetKey: "feed-bottom-action",
			}),
		);
		const scrollToIndex = vi.fn();
		(result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			scrollToIndex,
		} as unknown as VirtuosoHandle;
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, writable: true, value: 1000 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 600 },
		});

		act(() => result.current.scrollerRef(element));
		drainFrames(frames);
		act(() => element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));
		expect(result.current.followOutput).toBe(false);

		act(() => result.current.scrollToBottom());
		Object.defineProperty(element, "scrollHeight", { configurable: true, writable: true, value: 1024 });
		act(() => result.current.onTotalListHeightChange(1024));

		expect(scrollToIndex).toHaveBeenCalledWith({ index: "LAST", align: "end", behavior: "smooth" });
		// 流式期间由滑动跟随接管，不交给 Virtuoso 瞬间贴底；跟随意图恢复后，新长出的内容滑到底。
		expect(result.current.followOutput).toBe(false);
		drainFrames(frames);
		expect(element.scrollTop).toBe(624);
	});

	it("glides to the growing tail while streaming instead of jumping a whole line at once", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({ active: true, items: [{ id: "message-1" }], resetKey: "feed-glide" }),
		);
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, writable: true, value: 1000 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 600 },
		});
		act(() => result.current.scrollerRef(element));
		drainFrames(frames);

		// 新长出一行。
		Object.defineProperty(element, "scrollHeight", { configurable: true, writable: true, value: 1024 });
		act(() => result.current.onTotalListHeightChange(1024));
		const positions: number[] = [];
		let now = 1000;
		while (frames.length > 0 && positions.length < 100) {
			act(() => frames.shift()?.(now));
			positions.push(element.scrollTop);
			now += 16;
		}

		// 第一帧只走一小段，之后逐帧逼近，约 200ms 内到底。
		expect(positions[0]).toBeGreaterThan(600);
		expect(positions[0]).toBeLessThan(610);
		for (let index = 1; index < positions.length; index++) {
			expect(positions[index]).toBeGreaterThanOrEqual(positions[index - 1] as number);
		}
		expect(positions.at(-1)).toBe(624);
		expect(positions.length * 16).toBeLessThanOrEqual(320);
	});

	it("caps the glide at about 60 updates per second on high refresh displays", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({ active: true, items: [{ id: "message-1" }], resetKey: "feed-glide-cap" }),
		);
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, writable: true, value: 1000 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 600 },
		});
		act(() => result.current.scrollerRef(element));
		drainFrames(frames);
		Object.defineProperty(element, "scrollHeight", { configurable: true, writable: true, value: 1200 });
		act(() => result.current.onTotalListHeightChange(1200));

		let moves = 0;
		let previous = element.scrollTop;
		for (let frame = 0; frame < 24 && frames.length > 0; frame++) {
			act(() => frames.shift()?.(1000 + frame * 8.33));
			if (element.scrollTop !== previous) moves++;
			previous = element.scrollTop;
		}
		// 120Hz 下 24 帧约 200ms，推进次数约为一半。
		expect(moves).toBeLessThanOrEqual(13);
		expect(moves).toBeGreaterThanOrEqual(10);
	});

	it("snaps straight to the tail when streaming content grows by more than a screen", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({ active: true, items: [{ id: "message-1" }], resetKey: "feed-glide-snap" }),
		);
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, writable: true, value: 1000 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 600 },
		});
		act(() => result.current.scrollerRef(element));
		drainFrames(frames);
		Object.defineProperty(element, "scrollHeight", { configurable: true, writable: true, value: 3000 });
		act(() => result.current.onTotalListHeightChange(3000));
		act(() => frames.shift()?.(1000));

		expect(element.scrollTop).toBe(2600);
		expect(frames).toHaveLength(0);
	});

	it("recognizes an upward scrollbar drag as history-browsing intent", () => {
		vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-pointer",
			}),
		);
		const element = document.createElement("div");
		Object.defineProperty(element, "scrollTop", { configurable: true, writable: true, value: 600 });

		act(() => result.current.scrollerRef(element));
		act(() => element.dispatchEvent(new MouseEvent("pointerdown", { button: 0 })));
		element.scrollTop = 400;
		act(() => element.dispatchEvent(new Event("scroll")));

		expect(result.current.followOutput).toBe(false);
	});

	it("does not read scrollTop on the wheel-scroll hot path", () => {
		vi.useFakeTimers();
		vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-wheel-layout",
			}),
		);
		const readScrollTop = vi.fn(() => 600);
		const element = document.createElement("div");
		Object.defineProperty(element, "scrollTop", { configurable: true, get: readScrollTop });

		act(() => result.current.scrollerRef(element));
		readScrollTop.mockClear();
		act(() => {
			element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
			element.dispatchEvent(new Event("scroll"));
		});

		expect(readScrollTop).not.toHaveBeenCalled();
	});

	it("captures state once after scrolling settles instead of on every scroll frame", () => {
		vi.useFakeTimers();
		vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-scroll-capture",
			}),
		);
		const getState = vi.fn();
		(result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			getState,
		} as unknown as VirtuosoHandle;
		const element = document.createElement("div");

		act(() => result.current.scrollerRef(element));
		act(() => {
			element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
			element.dispatchEvent(new Event("scroll"));
			element.dispatchEvent(new Event("scroll"));
			element.dispatchEvent(new Event("scroll"));
		});
		expect(getState).not.toHaveBeenCalled();

		act(() => vi.advanceTimersByTime(250));

		expect(getState).toHaveBeenCalledOnce();
	});

	it("coalesces virtual total-height changes and pins the tail only while follow intent is active", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result } = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }],
				resetKey: "feed-height",
			}),
		);
		const element = document.createElement("div");
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, writable: true, value: 1200 },
			clientHeight: { configurable: true, value: 400 },
			scrollTop: { configurable: true, writable: true, value: 600 },
		});

		act(() => result.current.scrollerRef(element));
		frames.splice(0);
		act(() => {
			result.current.onTotalListHeightChange(1100);
			result.current.onTotalListHeightChange(1200);
		});

		expect(frames).toHaveLength(1);
		act(() => frames.shift()?.(0));
		expect(element.scrollTop).toBe(800);

		act(() => element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));
		Object.defineProperty(element, "scrollHeight", { configurable: true, writable: true, value: 1600 });
		act(() => result.current.onTotalListHeightChange(1600));
		// 只刷新回到底部按钮的可见性，不能恢复追底。
		expect(frames).toHaveLength(1);
		drainFrames(frames);
		expect(result.current.followOutput).toBe(false);
		expect(element.scrollTop).toBe(800);
	});

	it("does not leak history-browsing follow state into the next session", () => {
		vi.useFakeTimers();
		vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const { result, rerender } = renderHook(
			({ resetKey }) =>
				useMessageFeedScrollModel({
					active: false,
					items: [{ id: "message-1" }],
					resetKey,
				}),
			{ initialProps: { resetKey: "feed-a" } },
		);
		const element = document.createElement("div");

		act(() => result.current.scrollerRef(element));
		act(() => {
			element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
			element.dispatchEvent(new Event("scroll"));
		});
		expect(result.current.followOutput).toBe(false);

		rerender({ resetKey: "feed-b" });
		act(() => vi.advanceTimersByTime(250));

		expect(result.current.followOutput).toBe("auto");
	});

	it("keeps one end-aligned tail location while an empty session hydrates", () => {
		const { result, rerender } = renderHook(
			({ items }: { items: Array<{ id: string }> }) =>
				useMessageFeedScrollModel({
					active: false,
					items,
					resetKey: "progressive-feed",
				}),
			{ initialProps: { items: [] as Array<{ id: string }> } },
		);

		expect(result.current.initialTopMostItemIndex).toEqual({ index: "LAST", align: "end" });

		rerender({ items: Array.from({ length: 25 }, (_, index) => ({ id: `message-${index}` })) });

		expect(result.current.initialTopMostItemIndex).toEqual({ index: "LAST", align: "end" });
	});

	it("does not issue a second tail scroll when switching sessions", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		const items = [{ id: "message-1" }];
		const { result, rerender } = renderHook(
			({ resetKey }) =>
				useMessageFeedScrollModel({
					active: false,
					items,
					resetKey,
				}),
			{ initialProps: { resetKey: "feed-a" } },
		);
		const scrollToIndex = vi.fn();
		(result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			scrollToIndex,
		} as unknown as VirtuosoHandle;
		frames.splice(0);

		rerender({ resetKey: "feed-b" });
		act(() => {
			for (const callback of frames.splice(0)) callback(0);
		});

		expect(result.current.initialTopMostItemIndex).toEqual({ index: "LAST", align: "end" });
		expect(scrollToIndex).not.toHaveBeenCalled();
	});

	it("caches measured item state and exposes it for a later remount", () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const resetKey = `feed-state-${Math.random()}`;
		const snapshot = {
			scrollTop: 240,
			ranges: [{ startIndex: 0, endIndex: 1, size: 180 }],
		};
		const first = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }, { id: "message-2" }],
				resetKey,
			}),
		);
		(first.result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			getState: (callback: (state: typeof snapshot) => void) => callback(snapshot),
		} as unknown as VirtuosoHandle;
		const element = document.createElement("div");
		act(() => first.result.current.scrollerRef(element));
		// The reader scrolls up into the history: that position is worth coming back to.
		act(() => {
			element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
		});
		first.unmount();

		const second = renderHook(() =>
			useMessageFeedScrollModel({
				active: false,
				items: [{ id: "message-1" }, { id: "message-2" }],
				resetKey,
			}),
		);

		expect(second.result.current).toMatchObject({
			followOutput: false,
			restoreStateFrom: snapshot,
			initialTopMostItemIndex: undefined,
		});
		second.unmount();

		const progressive = renderHook(
			({ items }: { items: Array<{ id: string }> }) =>
				useMessageFeedScrollModel({
					active: false,
					items,
					resetKey,
				}),
			{ initialProps: { items: [] as Array<{ id: string }> } },
		);

		expect(progressive.result.current.restoreStateFrom).toBeUndefined();

		progressive.rerender({ items: [{ id: "message-1" }, { id: "message-2" }] });

		expect(progressive.result.current.restoreStateFrom).toBeUndefined();
		progressive.unmount();
	});

	it("does not remember a position while the feed follows its tail", () => {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		const resetKey = `feed-tail-${Math.random()}`;
		const items = [{ id: "message-1" }, { id: "message-2" }];
		const first = renderHook(() => useMessageFeedScrollModel({ active: false, items, resetKey }));
		// Mid-way to the bottom while heights are still being measured.
		(first.result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			getState: (callback: (state: { scrollTop: number; ranges: [] }) => void) =>
				callback({ scrollTop: 120, ranges: [] }),
		} as unknown as VirtuosoHandle;
		act(() => first.result.current.scrollerRef(document.createElement("div")));
		first.unmount();

		const second = renderHook(() => useMessageFeedScrollModel({ active: false, items, resetKey }));

		expect(second.result.current).toMatchObject({
			followOutput: "auto",
			restoreStateFrom: undefined,
			initialTopMostItemIndex: { index: "LAST", align: "end" },
		});
		second.unmount();
	});
});
