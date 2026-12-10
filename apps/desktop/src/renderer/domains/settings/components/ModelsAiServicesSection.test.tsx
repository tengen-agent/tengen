// @vitest-environment jsdom
import type { ModelsConfigData, PresetModelsResult, PresetProviderInfo } from "@preload/api.js";
import { magpieHandoverDialogAtom } from "@shared/store/magpie-handover-atoms";
import { localModelsConfigAtom } from "@shared/store/model-catalog";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createStore, Provider as JotaiProvider } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelsAiServicesSection } from "./ModelsAiServicesSection";
import { useModelsSettingsModel } from "./useModelsSettingsModel";

const { mockRevalidate } = vi.hoisted(() => ({
	mockRevalidate: vi.fn(async () => undefined),
}));

vi.mock("react-i18next", () => {
	const translation = {
		t: (key: string, opts?: Record<string, unknown>) => {
			if (key === "modelsCount" && opts?.count !== undefined) return `${opts.count} models`;
			if (key === "toggleProvider" && opts?.provider) return `toggle:${opts.provider}`;
			if (key === "apiKeyDirect" && opts?.provider) return `apiKeyDirect:${opts.provider}`;
			return key;
		},
		i18n: { language: "zh-CN" },
	};
	return { useTranslation: () => translation };
});
vi.mock("./recordSettingsUsage", () => ({ recordSettingsUsage: vi.fn() }));
vi.mock("@shared/store/toast-atoms", () => ({ showToast: vi.fn() }));
vi.mock("@shared/store/model-catalog", async () => {
	const { atom } = await import("jotai");
	return {
		localModelsConfigAtom: atom<ModelsConfigData | null>({ providers: {} }),
		modelCatalog: { revalidate: mockRevalidate },
	};
});

const PRESETS: PresetProviderInfo[] = [
	{
		id: "claude",
		displayName: "Claude",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		icon: "claude",
		catalogModels: [{ id: "claude-sonnet-4" }],
	},
	{
		id: "deepseek",
		displayName: "DeepSeek",
		api: "openai-completions-deepseek",
		baseUrl: "https://api.deepseek.com",
		icon: "deepseek",
		catalogModels: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
	},
	{
		id: "magpie",
		displayName: "Magpie",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:3425/v1",
		icon: "magpie",
		managedBy: "magpie",
		catalogModels: [],
	},
];

function Harness(): JSX.Element | null {
	const model = useModelsSettingsModel();
	if (!model.config) return null;
	return <ModelsAiServicesSection config={model.config} model={model} />;
}

function renderWithStore(initialConfig: ModelsConfigData) {
	const store = createStore();
	store.set(localModelsConfigAtom, initialConfig);

	const savedConfigs: ModelsConfigData[] = [];
	const set = async (nextConfig: ModelsConfigData) => {
		savedConfigs.push(nextConfig);
		store.set(localModelsConfigAtom, nextConfig);
	};
	const refreshPresetModels = vi.fn(async (providerId: string): Promise<PresetModelsResult> => ({
		models: [{ id: `${providerId}-model-1` }],
	}));
	const listPresets = vi.fn(async () => ({
		providers: PRESETS,
		catalogSource: "live" as const,
	}));

	(window as unknown as { tengen: unknown }).tengen = {
		models: {
			set,
			listPresets,
			onPresetsUpdated: vi.fn(() => () => {}),
			refreshPresetModels,
			refreshPresetCatalog: vi.fn(async () => ({ ok: true, elapsedMs: 12, modelCount: 3 })),
			copyApiKey: vi.fn(async () => true),
			fetchProviderModels: vi.fn(async () => ({ models: [] })),
			probe: vi.fn(async () => ({ ok: true })),
		},
	};

	const view = render(
		<JotaiProvider store={store}>
			<Harness />
		</JotaiProvider>,
	);

	return { store, savedConfigs, refreshPresetModels, listPresets, ...view };
}

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("ModelsAiServicesSection", () => {
	beforeEach(() => {
		mockRevalidate.mockClear();
	});

	it("renders only configured providers on the main page and hides unconfigured presets", async () => {
		renderWithStore({
			providers: {
				load: {
					api: "openai-responses",
					baseUrl: "https://ai-load.example.com/v1",
					models: [{ id: "gpt-5" }],
				},
				deepseek: {
					source: "template",
					templateId: "deepseek",
					displayName: "DeepSeek",
					api: "openai-completions-deepseek",
					baseUrl: "https://api.deepseek.com",
					icon: "deepseek",
					apiKey: "***",
					models: [{ id: "deepseek-chat" }],
				},
			},
		});

		await waitFor(() => expect(screen.getByText("DeepSeek")).toBeTruthy());
		expect(screen.getByText("load")).toBeTruthy();
		// 未配置的预设和未接入的 Magpie 不应占用主列表空间。
		expect(screen.queryByText("Claude")).toBeNull();
		expect(screen.queryByText("Magpie")).toBeNull();
	});

	it("opens the add AI service modal, filters options, and configures a preset provider end-to-end", async () => {
		const { savedConfigs, refreshPresetModels } = renderWithStore({ providers: {} });

		await waitFor(() => expect(screen.getByText("noAiServicesConfigured")).toBeTruthy());

		// 点击添加按钮弹出服务选择弹窗，展示自定义端点、预设服务商和 Magpie。
		fireEvent.click(screen.getAllByRole("button", { name: "addAiService" })[0] as HTMLElement);

		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("customEndpoint")).toBeTruthy();
		expect(within(dialog).getByText("Claude")).toBeTruthy();
		expect(within(dialog).getByText("DeepSeek")).toBeTruthy();
		expect(within(dialog).getByText("Magpie")).toBeTruthy();

		// 搜索可筛选预设，搜不到时可一键清除恢复列表。
		const searchInput = within(dialog).getByPlaceholderText("filterServicesPlaceholder");
		fireEvent.change(searchInput, { target: { value: "not-exist" } });
		expect(within(dialog).getByText("noMatchingServices")).toBeTruthy();
		fireEvent.click(within(dialog).getByText("clearServiceSearch"));
		expect(within(dialog).getByText("DeepSeek")).toBeTruthy();

		fireEvent.change(searchInput, { target: { value: "deepseek" } });
		expect(within(dialog).queryByText("Claude")).toBeNull();
		fireEvent.click(within(dialog).getByRole("button", { name: /DeepSeek/ }));

		// 切到 API Key 配置步骤：先模拟校验失败，弹窗不关闭并展示行内错误。
		refreshPresetModels.mockResolvedValueOnce({
			models: [],
			error: { code: "invalid-key", params: { host: "api.deepseek.com", status: 401 } },
		});
		const keyInput = within(dialog).getByLabelText("apiKeyDirect:DeepSeek");
		fireEvent.change(keyInput, { target: { value: "sk-wrong" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "enable" }));

		await waitFor(() => expect(within(dialog).getByText("presetErrorInvalidKey")).toBeTruthy());
		expect(savedConfigs).toHaveLength(0);

		// 改成有效 key 后保存落盘、弹窗关闭，DeepSeek 出现在主列表里。
		fireEvent.change(keyInput, { target: { value: "sk-valid" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "enable" }));

		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers.deepseek).toMatchObject({
			source: "template",
			templateId: "deepseek",
			apiKey: "sk-valid",
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.getByText("DeepSeek")).toBeTruthy();
		expect(screen.queryByText("noAiServicesConfigured")).toBeNull();
	});

	it("opens the custom endpoint form from the modal and adds a custom provider", async () => {
		const { savedConfigs } = renderWithStore({ providers: {} });

		await waitFor(() => expect(screen.getByText("noAiServicesConfigured")).toBeTruthy());
		fireEvent.click(screen.getAllByRole("button", { name: "addAiService" })[0] as HTMLElement);

		const pickerDialog = await screen.findByRole("dialog");
		fireEvent.click(within(pickerDialog).getByRole("button", { name: /customEndpoint/ }));

		// 切换到自定义服务商表单弹窗并填写保存。
		const formDialog = await screen.findByRole("dialog");
		expect(within(formDialog).getByText("addProvider")).toBeTruthy();
		fireEvent.change(within(formDialog).getByPlaceholderText("e.g. ollama, lm-studio"), {
			target: { value: "my-local" },
		});
		fireEvent.change(within(formDialog).getByPlaceholderText("e.g. http://localhost:11434/v1"), {
			target: { value: "http://127.0.0.1:11434/v1" },
		});
		fireEvent.click(within(formDialog).getByRole("button", { name: "add" }));

		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers["my-local"]).toMatchObject({
			baseUrl: "http://127.0.0.1:11434/v1",
			models: [],
		});
		expect(screen.getByText("my-local")).toBeTruthy();
	});

	it("opens the Magpie connection guide when Magpie is chosen in the modal", async () => {
		const { store } = renderWithStore({ providers: {} });

		await waitFor(() => expect(screen.getByText("noAiServicesConfigured")).toBeTruthy());
		fireEvent.click(screen.getAllByRole("button", { name: "addAiService" })[0] as HTMLElement);

		const pickerDialog = await screen.findByRole("dialog");
		fireEvent.click(within(pickerDialog).getByRole("button", { name: /Magpie/ }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(store.get(magpieHandoverDialogAtom)).toEqual({ reason: "guide" });
	});

	it("toggles a custom provider off while keeping it in the configured list", async () => {
		const { savedConfigs } = renderWithStore({
			providers: {
				load: {
					api: "openai-responses",
					baseUrl: "https://ai-load.example.com/v1",
					models: [{ id: "gpt-5" }],
				},
			},
		});

		await waitFor(() => expect(screen.getByText("load")).toBeTruthy());
		const toggle = screen.getByRole("switch", { name: "toggle:load" });
		fireEvent.click(toggle);

		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]).toEqual({
			providers: {
				load: {
					api: "openai-responses",
					baseUrl: "https://ai-load.example.com/v1",
					models: [{ id: "gpt-5" }],
					disabled: true,
				},
			},
		});
		expect(screen.getByText("load")).toBeTruthy();
		expect(screen.getByRole("switch", { name: "toggle:load" }).getAttribute("aria-checked")).toBe("false");
	});

	it("pins and drag-reorders configured providers and preset models in place", async () => {
		const { savedConfigs } = renderWithStore({
			providers: {
				load: {
					api: "openai-responses",
					baseUrl: "https://ai-load.example.com/v1",
					models: [{ id: "gpt-5" }],
				},
				deepseek: {
					source: "template",
					templateId: "deepseek",
					displayName: "DeepSeek",
					api: "openai-completions-deepseek",
					baseUrl: "https://api.deepseek.com",
					icon: "deepseek",
					apiKey: "***",
					models: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
				},
			},
		});

		await waitFor(() => expect(screen.getByText("DeepSeek")).toBeTruthy());

		// 点击第二个服务商（DeepSeek）的「置顶」按钮，将其排到第一位。
		fireEvent.click(screen.getByRole("button", { name: "pinToTop" }));
		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(Object.keys(savedConfigs[0]?.providers ?? {})).toEqual(["deepseek", "load"]);

		// 展开 DeepSeek 模型列表并将第二个模型（deepseek-reasoner）置顶。
		fireEvent.click(screen.getByRole("button", { name: /DeepSeek/ }));
		await screen.findByText("deepseek-reasoner");
		const modelRegion = screen.getByRole("region", { name: "modelListLabel" });
		fireEvent.click(within(modelRegion).getByRole("button", { name: "pinToTop" }));

		await waitFor(() => expect(savedConfigs).toHaveLength(2));
		expect(savedConfigs[1]?.providers.deepseek?.models?.map((m) => m.id)).toEqual([
			"deepseek-reasoner",
			"deepseek-chat",
		]);
	});
});
