// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MODEL_PAGE_SIZE, ModelsProviderRow } from "./ModelsProviderRow";
import type { ModelsSettingsModel } from "./useModelsSettingsModel";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, opts?: { n?: number }) => (opts?.n === undefined ? key : `${key}:${opts.n}`),
	}),
}));

vi.mock("./ModelsProviderForm", () => ({ ModelsProviderForm: () => null }));

const MANY_MODELS = Array.from({ length: 25 }, (_, index) => ({ id: `model-${index + 1}` }));

function stubModel(
	overrides: {
		expandedProvider?: string | null;
		api?: string;
		providerErrors?: Record<string, string>;
		disabled?: boolean;
		onToggleProviderEnabled?: ModelsSettingsModel["onToggleProviderEnabled"];
		onReorderModels?: ModelsSettingsModel["onReorderModels"];
		onPinModel?: ModelsSettingsModel["onPinModel"];
	} = {},
): ModelsSettingsModel {
	return {
		config: {
			providers: {
				local: {
					baseUrl: "http://localhost:11434/v1",
					...(overrides.api === undefined ? { api: "openai-completions" } : overrides.api ? { api: overrides.api } : {}),
					models: MANY_MODELS,
					...(overrides.disabled ? { disabled: true } : {}),
				},
			},
		},
		providerErrors: overrides.providerErrors ?? {},
		expandedProvider: overrides.expandedProvider !== undefined ? overrides.expandedProvider : "local",
		editingProvider: null,
		fetchingModelsFor: null,
		saving: false,
		onToggleProvider: vi.fn(),
		onToggleProviderEnabled: overrides.onToggleProviderEnabled ?? vi.fn(async () => undefined),
		onReorderModels: overrides.onReorderModels ?? vi.fn(async () => undefined),
		onPinModel: overrides.onPinModel ?? vi.fn(async () => undefined),
		onStartAddModel: vi.fn(),
		onStartEditProvider: vi.fn(),
		onCancelEditProvider: vi.fn(),
		onDeleteProvider: vi.fn(),
		onCopyProviderApiKey: vi.fn(),
		onStartEditModel: vi.fn(),
		onDeleteModel: vi.fn(),
		onStartFetchProviderModels: vi.fn(),
	} as unknown as ModelsSettingsModel;
}

function visibleRowCount(): number {
	// 模型行的稳定特征是 group 类（行级 hover 容器）；id 文案在行内出现两次，不能按文本计数。
	return document.querySelectorAll(".group").length;
}

describe("ModelsProviderRow model list pagination", () => {
	it("shows the first page only and reveals the rest ten at a time", () => {
		render(<ModelsProviderRow name="local" model={stubModel()} />);

		expect(visibleRowCount()).toBe(MODEL_PAGE_SIZE);
		// 引导按钮带剩余数量，首屏后还剩 15 个。
		expect(screen.getByText("showMoreModels:15")).toBeTruthy();

		fireEvent.click(screen.getByText("showMoreModels:15"));

		expect(visibleRowCount()).toBe(MODEL_PAGE_SIZE * 2);
		expect(screen.getByText("showMoreModels:5")).toBeTruthy();

		fireEvent.click(screen.getByText("showMoreModels:5"));

		expect(visibleRowCount()).toBe(25);
		expect(screen.queryByText(/showMoreModels/)).toBeNull();
	});

	it("resets pagination when the provider is collapsed and expanded again", () => {
		const { rerender } = render(<ModelsProviderRow name="local" model={stubModel()} />);
		fireEvent.click(screen.getByText("showMoreModels:15"));
		expect(visibleRowCount()).toBe(20);

		// 收起后可见数应回到首页大小。
		rerender(<ModelsProviderRow name="local" model={stubModel({ expandedProvider: null })} />);
		rerender(<ModelsProviderRow name="local" model={stubModel()} />);

		expect(visibleRowCount()).toBe(MODEL_PAGE_SIZE);
	});

	it("toggles enabled state through the provider switch", () => {
		const toggled: Array<[string, boolean]> = [];
		const onToggleProviderEnabled = async (name: string, next: boolean) => {
			toggled.push([name, next]);
		};
		render(<ModelsProviderRow name="local" model={stubModel({ onToggleProviderEnabled })} />);

		const toggle = screen.getByRole("switch", { name: "toggleProvider" });
		expect(toggle.getAttribute("aria-checked")).toBe("true");

		fireEvent.click(toggle);
		expect(toggled).toEqual([["local", false]]);
	});

	it("pins and drag-reorders models inside a custom provider", () => {
		const pinned: Array<[string, string]> = [];
		const reordered: Array<[string, string, string | null]> = [];
		render(
			<ModelsProviderRow
				name="local"
				model={stubModel({
					onPinModel: async (provider, modelId) => {
						pinned.push([provider, modelId]);
					},
					onReorderModels: async (provider, fromId, insertBeforeId) => {
						reordered.push([provider, fromId, insertBeforeId]);
					},
				})}
			/>,
		);

		// 第二条模型（model-2）点击置顶按钮（首个模型不显示置顶按钮）。
		const pinButtons = screen.getAllByRole("button", { name: "pinToTop" });
		fireEvent.click(pinButtons[0] as HTMLElement);
		expect(pinned).toEqual([["local", "model-2"]]);

		// 将第 1 条（model-1）拖到第 3 条（model-3）下半部 ⇒ 插到 model-4 之前。
		const handles = screen.getAllByTitle("dragToReorder");
		const dataTransfer = { effectAllowed: "", dropEffect: "", setData: () => undefined, getData: () => "" };
		const fireDrag = (type: string, element: HTMLElement, clientY: number) => {
			const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
			Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
			fireEvent(element, event);
		};
		fireDrag("dragstart", handles[0] as HTMLElement, 0);
		fireDrag("dragover", (handles[2] as HTMLElement).parentElement as HTMLElement, 10);
		fireDrag("drop", (handles[2] as HTMLElement).parentElement as HTMLElement, 10);

		expect(reordered).toEqual([["local", "model-1", "model-4"]]);
	});

	it("shows a missing API warning instead of pretending openai-completions when api is absent", () => {
		render(<ModelsProviderRow name="local" model={stubModel({ api: "", expandedProvider: null })} />);

		expect(screen.getByText("missingApiType")).toBeTruthy();
		expect(screen.queryByText(/openai-completions/)).toBeNull();
	});

	it("surfaces an invalid config badge and error alert when the provider failed runtime validation", () => {
		render(
			<ModelsProviderRow
				name="local"
				model={stubModel({
					expandedProvider: null,
					providerErrors: { local: "models/0/contextWindow: Expected number" },
				})}
			/>,
		);

		expect(screen.getByText("providerConfigInvalid")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toContain("models/0/contextWindow: Expected number");
	});
});
