// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { ModelSelectorTrigger } from "./ModelSelectorTrigger";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("ModelSelectorTrigger", () => {
	it("输入栏 inline 态在存在思考强度时渲染可读胶囊并包含在悬停 title 中", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);

		await act(async () =>
			root.render(
				createElement(ModelSelectorTrigger, {
					label: "Sol",
					reasoningLabel: "高",
					variant: "inline",
				}),
			),
		);

		const button = container.querySelector("button");
		const badge = container.querySelector('[data-slot="model-selector-reasoning-badge"]');
		expect(button?.getAttribute("title")).toBe("Sol · 高");
		expect(badge?.textContent).toBe("高");
		expect(badge?.className).toContain("text-[11px]");
		expect(badge?.className).not.toContain("text-[9px]");

		await act(async () => root.unmount());
		container.remove();
	});

	it("没有思考强度时不渲染徽标，且显式 title 优先生效", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);

		await act(async () =>
			root.render(
				createElement(ModelSelectorTrigger, {
					label: "Sol",
					variant: "inline",
				}),
			),
		);

		expect(container.querySelector("button")?.getAttribute("title")).toBe("Sol");
		expect(container.querySelector('[data-slot="model-selector-reasoning-badge"]')).toBeNull();

		await act(async () =>
			root.render(
				createElement(ModelSelectorTrigger, {
					label: "Sol",
					reasoningLabel: "高",
					title: "自定义提示",
					variant: "field",
				}),
			),
		);

		expect(container.querySelector("button")?.getAttribute("title")).toBe("自定义提示");
		expect(container.querySelector('[data-slot="model-selector-reasoning-badge"]')?.textContent).toBe("高");

		await act(async () => root.unmount());
		container.remove();
	});
});
