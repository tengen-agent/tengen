// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { ToolCallDiffStats } from "./ToolCallBlockView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("ToolCallDiffStats", () => {
	it("新增行数用绿色、减少行数用红色展示，并与总卡片数字格式一致", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => root.render(createElement(ToolCallDiffStats, { additions: 12, deletions: 4 })));

		const stats = container.querySelector('[data-slot="tool-call-diff-stats"]');
		expect(stats).not.toBeNull();
		const spans = Array.from(stats?.querySelectorAll("span") ?? []);
		expect(spans.map((span) => span.textContent)).toEqual(["+12", "−4"]);
		expect(spans[0]?.className).toContain("text-emerald-400");
		expect(spans[1]?.className).toContain("text-destructive");

		await act(async () => root.unmount());
		container.remove();
	});

	it("只在已挂载数字变化时滚动，并立即采用最新的可访问值", async () => {
		const container = document.createElement("div");
		const root = createRoot(container);
		const render = (additions: number, animate = true) =>
			act(async () => root.render(createElement(ToolCallDiffStats, { additions, deletions: 0, animate, label: `+${additions}` })));
		await render(42);
		expect(container.querySelector("[data-direction]")).toBeNull();
		await render(45);
		const up = container.querySelector('[data-direction="up"]');
		expect(up?.textContent).toBe("52");
		expect(up?.querySelector('[aria-hidden="true"]')?.textContent).toBe("2");
		await render(43);
		expect(container.querySelector('[data-direction="up"]')).toBeNull();
		expect(container.querySelector('[data-direction="down"]')?.textContent).toBe("35");
		expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("+43");
		await act(async () => {
			container.querySelector('[data-direction="down"]')?.dispatchEvent(new Event("animationend", { bubbles: true }));
		});
		expect(container.textContent).toBe("+43");
		await render(44, false);
		expect(container.textContent).toBe("+44");
		await act(async () => root.unmount());
	});

	it("仅新增或仅删除时只展示非零项，均为 0 时不渲染", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);

		await act(async () => root.render(createElement(ToolCallDiffStats, { additions: 20, deletions: 0 })));
		expect(container.textContent).toBe("+20");

		await act(async () => root.render(createElement(ToolCallDiffStats, { additions: 0, deletions: 3 })));
		expect(container.textContent).toBe("−3");

		await act(async () => root.render(createElement(ToolCallDiffStats, { additions: 0, deletions: 0 })));
		expect(container.querySelector('[data-slot="tool-call-diff-stats"]')).toBeNull();

		await act(async () => root.unmount());
		container.remove();
	});
});
