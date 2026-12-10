// @vitest-environment jsdom
import { LiveThinkingView } from "@tengen-agent/theme-ui/chat";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
	vi.unstubAllGlobals();
});

/** 卡片内的滚动窗口：带 maxHeight 的那层。 */
function viewportOf(container: HTMLElement): HTMLElement {
	const viewport = container.querySelector<HTMLElement>("[style*='max-height']");
	if (!viewport) throw new Error("viewport not rendered");
	return viewport;
}

function mockScrollMetrics(element: HTMLElement, scrollHeight: number, clientHeight: number): void {
	Object.defineProperties(element, {
		scrollHeight: { configurable: true, get: () => scrollHeight },
		clientHeight: { configurable: true, get: () => clientHeight },
		scrollTop: { configurable: true, writable: true, value: 0 },
	});
}

/** 跑完挂载时排下的帧（入场过渡与首次滚底定位），之后的断言只看追加内容引起的滚动。 */
function flushMountFrames(frames: FrameRequestCallback[]): void {
	while (frames.length > 0) act(() => frames.shift()?.(0));
}

describe("LiveThinkingView", () => {
	it("short appends land on the bottom in one frame instead of easing frame by frame", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());

		const { container, rerender } = render(<LiveThinkingView text="one line" />);
		const viewport = viewportOf(container);
		flushMountFrames(frames);
		// 一行半的追加：毛玻璃窗口每帧都要整窗重合成，这么短的距离不值得一串 rAF。
		mockScrollMetrics(viewport, 96, 64);
		rerender(<LiveThinkingView text="one line\ntwo lines" />);

		expect(frames).toHaveLength(1);
		act(() => frames.shift()?.(0));
		expect(viewport.scrollTop).toBe(32);
		expect(frames).toHaveLength(0);
	});

	it("large jumps still ease and finish without snapping mid-way", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());

		const { container, rerender } = render(<LiveThinkingView text="one line" />);
		const viewport = viewportOf(container);
		flushMountFrames(frames);
		mockScrollMetrics(viewport, 364, 64);
		rerender(<LiveThinkingView text="one line\nmany more lines" />);

		act(() => frames.shift()?.(0));
		expect(viewport.scrollTop).toBeGreaterThan(0);
		expect(viewport.scrollTop).toBeLessThan(300);
		expect(frames).toHaveLength(1);

		// 缓动一旦开始就走到底：进入 48px 以内也不突然跳到终点。
		let guard = 0;
		while (300 - viewport.scrollTop > 48 && guard++ < 200) act(() => frames.shift()?.(0));
		expect(frames).toHaveLength(1);
		act(() => frames.shift()?.(0));
		expect(viewport.scrollTop).toBeLessThan(300);
		while (frames.length > 0 && guard++ < 400) act(() => frames.shift()?.(0));
		expect(viewport.scrollTop).toBe(300);
	});

	it("挂载时已有大段思考（切回正在运行的会话）：不播入场过渡，第一次定位直接落到底部", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());

		const { container } = render(<LiveThinkingView text={"checking the caller\n".repeat(30)} />);
		const root = container.firstElementChild as HTMLElement | null;
		expect(root?.className).toContain("grid-rows-[1fr]");

		const viewport = viewportOf(container);
		mockScrollMetrics(viewport, 664, 64);
		act(() => frames.shift()?.(0));
		expect(viewport.scrollTop).toBe(600);
		expect(frames).toHaveLength(0);
	});

	it("用 CSS grid 入场，而不是 motion 的 height:auto", () => {
		const { container } = render(<LiveThinkingView text="thinking..." />);
		const root = container.firstElementChild as HTMLElement | null;
		expect(root).not.toBeNull();
		expect(root?.className).toContain("grid");
		expect(root?.className).toContain("grid-rows-[0fr]");
		expect(root?.getAttribute("style") ?? "").not.toMatch(/height/i);
	});

	it("挂载执行过程字号作用域并按字号变量动态计算三行视口高度", () => {
		const { container } = render(<LiveThinkingView text="thinking..." />);
		const root = container.firstElementChild as HTMLElement | null;
		const viewport = viewportOf(container);

		expect(root?.getAttribute("data-font-scope")).toBe("process");
		expect(viewport.style.maxHeight).toContain("var(--tengen-font-scale, 1)");
		expect(viewport.style.maxHeight).toContain("* 3 + 16px");
	});

	it("visibleLines 控制滚动窗口可见的正文行数", () => {
		const { container } = render(<LiveThinkingView text="thinking..." visibleLines={6} />);

		expect(viewportOf(container).style.maxHeight).toContain("* 6 + 16px");
	});

	it("传入自定义 children 时去除外层 whitespace-pre-wrap 并保持滚底追踪", () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
			frames.push(callback);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());

		const { container, rerender } = render(
			<LiveThinkingView text="**Checking**">
				<strong>Checking</strong>
			</LiveThinkingView>,
		);
		const strong = container.querySelector("strong");
		expect(strong?.textContent).toBe("Checking");
		expect(strong?.closest(".whitespace-pre-wrap")).toBeNull();

		const viewport = viewportOf(container);
		flushMountFrames(frames);
		mockScrollMetrics(viewport, 96, 64);
		rerender(
			<LiveThinkingView text="**Checking**\nmore">
				<strong>Checking</strong>
				<p>more</p>
			</LiveThinkingView>,
		);
		expect(frames).toHaveLength(1);
		act(() => frames.shift()?.(0));
		expect(viewport.scrollTop).toBe(32);
	});
});
