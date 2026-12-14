// @vitest-environment jsdom
import { ExecutionIcon } from "@tengen-agent/theme-ui/chat/ExecutionIcon";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLiveAnimations, LIVE_ANIMATION_SELECTORS } from "./live-animations";

interface FakeAnimation {
	keyframes: Keyframe[];
	options: KeyframeAnimationOptions;
	startTime: number | null;
	playState: "running" | "idle";
	cancel: () => void;
}

const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
let created: Array<{ element: Element; animation: FakeAnimation }> = [];
let uninstall: (() => void) | undefined;

/** MutationObserver 回调走微任务；等一轮让它跑完。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	created = [];
	// jsdom 没有 Web Animations：只关心本模块建了什么动画、锁到了哪个起点。
	Object.defineProperty(Element.prototype, "animate", {
		configurable: true,
		value(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
			const animation: FakeAnimation = {
				keyframes,
				options,
				startTime: null,
				playState: "running",
				cancel() {
					if (this.playState === "idle") throw new Error("动画被重复取消");
					this.playState = "idle";
				},
			};
			created.push({ element: this, animation });
			return animation;
		},
	});
	vi.stubGlobal("matchMedia", () => ({ matches: false }));
});

afterEach(() => {
	uninstall?.();
	uninstall = undefined;
	document.body.replaceChildren();
	if (originalAnimate) Object.defineProperty(Element.prototype, "animate", originalAnimate);
	else Reflect.deleteProperty(Element.prototype, "animate");
	vi.unstubAllGlobals();
});

function mount(className: string): HTMLElement {
	const element = document.createElement("span");
	element.className = className;
	document.body.appendChild(element);
	return element;
}

describe("installLiveAnimations", () => {
	it("gives every registered indicator a stepped infinite animation locked to the document timeline origin", () => {
		const shimmer = mount("processing-shimmer");
		const ripple2 = mount("send-button-ripple send-button-ripple-2");
		uninstall = installLiveAnimations();

		expect(created.map((entry) => entry.element)).toEqual([shimmer, ripple2]);
		for (const { animation } of created) {
			expect(animation.options).toMatchObject({
				duration: 1600,
				easing: "steps(16, end)",
				iterations: Number.POSITIVE_INFINITY,
			});
		}
		// 同一相位：不管元素何时挂载都从时间线原点起算；第二圈波纹错开半周。
		expect(created[0]?.animation.startTime).toBe(0);
		expect(created[1]?.animation.startTime).toBe(-800);
	});

	it("attaches to indicators mounted later and cancels when they unmount or lose the class", async () => {
		uninstall = installLiveAnimations();
		const dot = mount("tengen-live-dot");
		const label = mount("todo-label-sheen");
		await flush();
		expect(created.map((entry) => entry.element)).toEqual([dot, label]);

		dot.remove();
		label.className = "";
		await flush();
		expect(created[0]?.animation.playState).toBe("idle");
		expect(created[1]?.animation.playState).toBe("idle");

		// 完成态换回进行态：按新类名重新挂上。
		label.className = "todo-label-sheen";
		await flush();
		expect(created).toHaveLength(3);
		expect(created[2]?.element).toBe(label);
	});

	it("逐个展示实际执行图标，局部笔画同拍；停止、切换和卸载均不残留动画", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const container = mount("icons");
		const root = createRoot(container);
		const running = () => created.filter(({ animation }) => animation.playState === "running");
		uninstall = installLiveAnimations(container);
		try {
			const kinds = [
				"model",
				"thinking",
				"read",
				"write",
				"edit",
				"shell",
				"search",
				"glob",
				"tree",
				"codemode",
				"skill",
				"todo",
				"tool",
			] as const;
			for (const kind of kinds) {
				await act(async () => root.render(createElement(ExecutionIcon, { kind, active: true })));
				const svg = container.querySelector("svg");
				expect(svg?.getAttribute("stroke")).toBe("currentColor");
				const parts = running();
				expect(parts.length, kind).toBeGreaterThan(0);
				for (const { element, animation } of parts) {
					expect(element.closest("svg")).toBe(svg);
					expect(element).not.toBe(svg);
					expect((animation.startTime ?? 1) % 100 === 0).toBe(true);
				}
				if (kind === "model" || kind === "read") {
					expect(new Set(parts.map(({ animation }) => animation.startTime)).size).toBe(3);
				}
			}
			await act(async () => root.render(createElement(ExecutionIcon, { kind: "tool" })));
			expect(running()).toHaveLength(0);
			await act(async () => root.render(createElement(ExecutionIcon, { kind: "shell", active: true })));
			expect(running()).toHaveLength(1);
		} finally {
			await act(async () => root.unmount());
		}
		expect(running()).toHaveLength(0);
	});

	it("在 React 复用同一笔画时切换动画，普通样式变化不重启动画", async () => {
		const part = mount("processing-shimmer");
		uninstall = installLiveAnimations();
		part.className = "processing-shimmer text-primary";
		await flush();
		expect(created).toHaveLength(1);
		part.className = "todo-marker-spin";
		await flush();
		expect(created[0]?.animation.playState).toBe("idle");
		expect(created[1]?.animation.keyframes.some((frame) => frame.transform)).toBe(true);
	});

	it("only animates compositor-friendly properties and starts every indicator in its resting look", () => {
		for (const selector of LIVE_ANIMATION_SELECTORS) mount(selector.replace(/^\./, "").replace(/\./g, " "));
		uninstall = installLiveAnimations();
		expect(created).toHaveLength(LIVE_ANIMATION_SELECTORS.length);
		for (const { animation } of created) {
			for (const frame of animation.keyframes) {
				const properties = Object.keys(frame).filter((key) => key !== "offset");
				expect(properties.every((key) => key === "opacity" || key === "transform")).toBe(true);
			}
		}
	});

	it("does nothing when the user prefers reduced motion", () => {
		vi.stubGlobal("matchMedia", () => ({ matches: true }));
		mount("processing-shimmer");
		uninstall = installLiveAnimations();
		expect(created).toHaveLength(0);
	});

	it("系统切换减少动态时立即静止，恢复时仅重挂仍在执行的部件", () => {
		const preference = Object.assign(new EventTarget(), { matches: false });
		vi.stubGlobal("matchMedia", () => preference);
		const cursor = mount("execution-cursor");
		const pencil = mount("execution-pencil");
		uninstall = installLiveAnimations();
		expect(created.map(({ animation }) => animation.playState)).toEqual(["running", "running"]);
		preference.matches = true;
		preference.dispatchEvent(new Event("change"));
		expect(created.map(({ animation }) => animation.playState)).toEqual(["idle", "idle"]);
		cursor.className = "";
		preference.matches = false;
		preference.dispatchEvent(new Event("change"));
		expect(
			created.filter(({ animation }) => animation.playState === "running").map(({ element }) => element),
		).toEqual([pencil]);
		uninstall();
		uninstall = undefined;
		preference.dispatchEvent(new Event("change"));
		expect(created.every(({ animation }) => animation.playState === "idle")).toBe(true);
	});

	it("cancels everything it created on uninstall", () => {
		mount("processing-shimmer");
		uninstall = installLiveAnimations();
		uninstall();
		uninstall = undefined;
		expect(created[0]?.animation.playState).toBe("idle");
	});
});
