// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ModelSelectorLabels,
	type ModelSelectorProviderGroup,
	ModelSelectorView,
} from "./ModelSelectorView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const labels: ModelSelectorLabels = {
	placeholder: "选择模型",
	searchPlaceholder: "搜索模型…",
	clearSearch: "清除搜索",
	noResults: "没有结果",
	noResultsHint: "换个关键词试试",
	reasoningHeader: "推理",
	modelHeader: "模型",
	cloudOnly: "云端",
	visionBadge: "识图",
	defaultBadge: "默认",
	levelLabel: (value) => value,
};

const groups: readonly ModelSelectorProviderGroup[] = [
	{
		provider: "anthropic",
		label: "Anthropic",
		models: [
			{ key: "anthropic/sonnet", provider: "anthropic", modelId: "sonnet", displayName: "Claude Sonnet" },
			{ key: "anthropic/opus", provider: "anthropic", modelId: "opus", displayName: "Claude Opus" },
		],
	},
];

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("ModelSelectorView multiSelect and panelHeader", () => {
	it("toggles multiple models while keeping menu open and preserving search query, and removes unavailable entries", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const singleSelected: string[] = [];
		const removedUnavailable: string[] = [];

		function Harness() {
			const [selectedKeys, setSelectedKeys] = useState<string[]>(["anthropic/sonnet"]);
			const [unavailable, setUnavailable] = useState<string[]>(["retired/old"]);
			return (
				<ModelSelectorView
					open
					selectedModel="anthropic/sonnet"
					selectedOption={groups[0]!.models[0]!}
					currentLevel="high"
					menuLevels={["low", "high"]}
					groups={groups}
					labels={labels}
					emptyOption={{ label: "跟随默认", onSelect: () => undefined }}
					onModelSelect={(key) => singleSelected.push(key)}
					onReasoningSelect={() => undefined}
					panelHeader={<div data-testid="panel-header">Header Controls</div>}
					multiSelect={{
						selectedKeys: new Set(selectedKeys),
						onToggle: (key) =>
							setSelectedKeys((current) =>
								current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
							),
						unavailableItems: unavailable.map((key) => ({
							key,
							label: key,
							removeLabel: `移除 ${key}`,
							onRemove: () => {
								removedUnavailable.push(key);
								setUnavailable((current) => current.filter((item) => item !== key));
							},
						})),
					}}
				/>
			);
		}

		await act(async () => {
			root.render(<Harness />);
		});

		expect(document.body.querySelector('[data-testid="panel-header"]')?.textContent).toBe("Header Controls");
		expect(document.body.querySelector('[data-slot="model-selector-reasoning-bar"]')).toBeNull();
		expect(document.body.textContent).not.toContain("跟随默认");

		const search = document.body.querySelector<HTMLInputElement>('input[type="search"]');
		expect(search).not.toBeNull();
		const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			valueSetter?.call(search, "Claude");
			search!.dispatchEvent(new Event("input", { bubbles: true }));
		});

		const sonnet = document.body.querySelector<HTMLElement>('[data-model-key="anthropic/sonnet"]');
		const opus = document.body.querySelector<HTMLElement>('[data-model-key="anthropic/opus"]');
		expect(sonnet?.getAttribute("role")).toBe("menuitemcheckbox");
		expect(sonnet?.getAttribute("aria-checked")).toBe("true");
		expect(opus?.getAttribute("aria-checked")).toBe("false");

		await act(async () => {
			opus?.click();
		});
		expect(document.body.querySelector('[data-model-key="anthropic/opus"]')?.getAttribute("aria-checked")).toBe(
			"true",
		);
		expect(search?.value).toBe("Claude");
		expect(singleSelected).toEqual([]);

		const removeButton = document.body.querySelector<HTMLButtonElement>('button[aria-label="移除 retired/old"]');
		expect(removeButton).not.toBeNull();
		await act(async () => {
			removeButton?.click();
		});
		expect(removedUnavailable).toEqual(["retired/old"]);
		expect(document.body.textContent).not.toContain("retired/old");

		await act(async () => root.unmount());
		container.remove();
	});
});
