// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionIcon } from "./ExecutionIcon";

let container: HTMLDivElement;
let root: Root;
let drawings: { element: Element; frames: Keyframe[]; options: KeyframeAnimationOptions; running: boolean }[];
const originalAnimate = Object.getOwnPropertyDescriptor(SVGElement.prototype, "animate");

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("matchMedia", () => ({ matches: false }));
	container = document.createElement("div");
	root = createRoot(container);
	drawings = [];
	Object.defineProperty(SVGElement.prototype, "animate", {
		configurable: true,
		value(this: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
			const drawing = { element: this, frames, options, running: true };
			drawings.push(drawing);
			return {
				cancel() {
					drawing.running = false;
				},
			};
		},
	});
});

afterEach(() => {
	act(() => root.unmount());
	if (originalAnimate) Object.defineProperty(SVGElement.prototype, "animate", originalAnimate);
	else Reflect.deleteProperty(SVGElement.prototype, "animate");
	vi.unstubAllGlobals();
});

describe("ExecutionIcon", () => {
	it("历史加载不重播，实时完成时只绘制勾选一次，切换后取消", () => {
		act(() => root.render(<ExecutionIcon kind="completed" />));
		expect(drawings).toHaveLength(0);
		act(() => root.render(<ExecutionIcon kind="read" active />));
		act(() => root.render(<ExecutionIcon kind="read" />));
		act(() => root.render(<ExecutionIcon kind="completed" />));
		act(() => root.render(<ExecutionIcon kind="completed" className="size-4" />));
		expect(drawings).toHaveLength(1);
		expect(drawings[0]?.element).toBe(container.querySelector("svg path"));
		expect(drawings[0]?.frames.map((frame) => frame.strokeDashoffset)).toEqual([1, 0]);
		expect(drawings[0]?.options.duration).toBeLessThanOrEqual(300);
		expect(drawings[0]?.options.iterations ?? 1).toEqual(1);
		act(() => root.render(<ExecutionIcon kind="model" active />));
		expect(drawings[0]?.running).toBe(false);
	});

	it("失败与取消不绘制勾选；减少动态时完成态也直接静止", () => {
		for (const kind of ["error", "cancelled"] as const) {
			act(() => root.render(<ExecutionIcon kind="shell" active />));
			act(() => root.render(<ExecutionIcon kind={kind} />));
		}
		vi.stubGlobal("matchMedia", () => ({ matches: true }));
		act(() => root.render(<ExecutionIcon kind="model" active />));
		act(() => root.render(<ExecutionIcon kind="completed" />));
		expect(drawings).toHaveLength(0);
		expect(container.querySelector("path")).not.toBeNull();
	});

	it("导出时保留调用方尺寸、主题色及静态几何图形；扩展图标保留指定的遮罩", () => {
		const exported = renderToStaticMarkup(<ExecutionIcon kind="codemode" className="size-4 text-primary" />);
		expect(exported).toContain('aria-hidden="true"');
		expect(exported).toContain('stroke="currentColor"');
		expect(exported).toContain("<path");
		expect(exported).toContain("size-4");
		expect(exported).toContain("text-primary");
		expect(exported).not.toContain("execution-left");
		act(() => root.render(<ExecutionIcon kind="icon-[solar--plug-circle-linear]" active />));
		expect(container.firstElementChild?.classList.contains("icon-[solar--plug-circle-linear]")).toBe(true);
		expect(container.firstElementChild?.classList.contains("execution-pulse")).toBe(true);
	});
});
