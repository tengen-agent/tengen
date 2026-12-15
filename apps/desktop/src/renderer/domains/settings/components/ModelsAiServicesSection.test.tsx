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
			if (key === "thinkingProtocol.modelLabel") return `protocol:${opts?.model}`;
			if (key === "modelsCount" && opts?.count !== undefined) return `${opts.count} models`;
			if (key === "toggleProvider" && opts?.provider) return `toggle:${opts.provider}`;
			if (key === "apiKeyDirect" && opts?.provider) return `apiKeyDirect:${opts.provider}`;
			if (key === "modelSettings.autoVersionPath") return `autoVersionPath:${opts?.segment}`;
			if (key === "modelSettings.requestUrlPreview") return `requestUrl:${opts?.url}`;
			return key;
		},
		i18n: { language: "zh-CN" },
	};
	return { useTranslation: () => translation };
});
vi.mock("./recordSettingsUsage", () => ({ recordSettingsUsage: vi.fn() }));
const notices = vi.hoisted(() => [] as unknown[]);
vi.mock("@shared/store/toast-atoms", () => ({ showToast: (notice: unknown) => notices.push(notice) }));
vi.mock("@shared/store/model-catalog", async () => {
	const { atom } = await import("jotai");
	return {
		localModelsConfigAtom: atom<ModelsConfigData | null>({ providers: {} }),
		modelCatalog: { revalidate: mockRevalidate },
	};
});

const PRESETS: PresetProviderInfo[] = [
	{
		id: "openai",
		displayName: "OpenAI",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
		icon: "openai",
		catalogModels: [{ id: "gpt-5" }],
	},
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
		notices.length = 0;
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
		expect(within(formDialog).getByRole("button", { name: "apiType" }).textContent).toBe("modelApi.openai-responses");
		const preference = within(formDialog).getByRole("button", { name: "modelSettings.transportLabel" });
		expect(preference.textContent).toBe("default");
		fireEvent.click(preference);
		fireEvent.click(await screen.findByRole("button", { name: "modelSettings.transportWebSocket" }));
		fireEvent.change(within(formDialog).getByPlaceholderText("modelSettings.endpointNamePlaceholder"), {
			target: { value: "my-local" },
		});
		fireEvent.change(within(formDialog).getByPlaceholderText("modelSettings.endpointUrlPlaceholder"), {
			target: { value: "http://127.0.0.1:11434/v1" },
		});
		fireEvent.click(within(formDialog).getByRole("button", { name: "add" }));

		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers["my-local"]).toMatchObject({
			api: "openai-responses",
			transportPreference: "prefer-websocket",
			baseUrl: "http://127.0.0.1:11434/v1",
			models: [],
		});
		expect(screen.getByText("my-local")).toBeTruthy();
	});

	it("新建自定义端点默认自适应版本段，实时预览请求地址，关闭后保存为原样使用", async () => {
		const { savedConfigs } = renderWithStore({ providers: {} });

		await waitFor(() => expect(screen.getByText("noAiServicesConfigured")).toBeTruthy());
		fireEvent.click(screen.getAllByRole("button", { name: "addAiService" })[0] as HTMLElement);
		fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /customEndpoint/ }));
		const formDialog = await screen.findByRole("dialog");

		const toggle = within(formDialog).getByRole("switch", { name: "autoVersionPath:v1" });
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		fireEvent.change(within(formDialog).getByPlaceholderText("modelSettings.endpointNamePlaceholder"), {
			target: { value: "root-gw" },
		});
		fireEvent.change(within(formDialog).getByPlaceholderText("modelSettings.endpointUrlPlaceholder"), {
			target: { value: "https://gw.example.com" },
		});
		expect(within(formDialog).getByText("requestUrl:https://gw.example.com/v1/responses")).toBeTruthy();

		// 切到 Gemini 原生协议时按 /v1beta 自适应。
		fireEvent.click(within(formDialog).getByRole("button", { name: "apiType" }));
		fireEvent.click(await screen.findByRole("button", { name: "modelApi.google-generative-ai" }));
		expect(within(formDialog).getByRole("switch", { name: "autoVersionPath:v1beta" })).toBeTruthy();
		expect(
			within(formDialog).getByText("requestUrl:https://gw.example.com/v1beta/models/{model}:generateContent"),
		).toBeTruthy();

		// 服务在根路径提供接口时关闭自适应，预览立即回到原始地址。
		fireEvent.click(within(formDialog).getByRole("button", { name: "apiType" }));
		fireEvent.click(await screen.findByRole("button", { name: "modelApi.openai-completions" }));
		fireEvent.click(within(formDialog).getByRole("switch", { name: "autoVersionPath:v1" }));
		expect(within(formDialog).getByText("requestUrl:https://gw.example.com/chat/completions")).toBeTruthy();
		fireEvent.click(within(formDialog).getByRole("button", { name: "add" }));

		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers["root-gw"]).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://gw.example.com",
			autoVersionPath: false,
		});
	});

	it("自定义模型继承 Messages，保存手动协议后重开并恢复自动，保留推理档位", async () => {
		const original = { id: "custom", reasoning: true, reasoningLevels: ["medium", "high"], defaultReasoningLevel: "high" };
		const { savedConfigs } = renderWithStore({ providers: {
			local: { api: "anthropic-messages", fineGrainedToolStreaming: false, models: [original] },
		} });
		fireEvent.click(screen.getByText("local"));
		const name = "thinkingProtocol.label";
		for (const [current, next] of [["auto", "standard"], ["standard", "auto"]]) {
			fireEvent.click(await screen.findByRole("button", { name: "editModel" }));
			const select = await screen.findByRole("button", { name });
			expect(select.textContent).toBe(`thinkingProtocol.${current}`);
			fireEvent.click(select);
			fireEvent.click(await screen.findByRole("button", { name: `thinkingProtocol.${next}` }));
			fireEvent.click(screen.getByRole("button", { name: "save" }));
			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		}
		expect(savedConfigs[0]?.providers.local?.models?.[0]).toMatchObject({ ...original, thinkingProtocol: "standard" });
		expect(savedConfigs[1]?.providers.local?.models?.[0]).not.toHaveProperty("thinkingProtocol");
		expect(savedConfigs[1]?.providers.local?.fineGrainedToolStreaming).toBe(false);
	});

	it("Claude 预设可在添加时关闭细粒度传输，之后无需重新输入密钥即可开启", async () => {
		const { savedConfigs } = renderWithStore({ providers: {} });
		const name = "modelSettings.fineGrainedToolStreaming";
		fireEvent.click((await screen.findAllByRole("button", { name: "addAiService" }))[0]!);
		fireEvent.click(await screen.findByRole("button", { name: /Claude/ }));
		const toggle = screen.getByRole("switch", { name });
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(toggle);
		fireEvent.change(screen.getByLabelText("apiKeyDirect:Claude"), { target: { value: "test-key" } });
		fireEvent.click(screen.getByRole("button", { name: "enable" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(savedConfigs[0]?.providers.claude?.fineGrainedToolStreaming).toBe(false);
		fireEvent.click(screen.getByText("Claude"));
		const saved = await screen.findByRole("switch", { name });
		expect(saved.getAttribute("aria-checked")).toBe("false");
		fireEvent.click(saved);
		await waitFor(() => expect(savedConfigs[1]?.providers.claude?.fineGrainedToolStreaming).toBe(true));
		expect(savedConfigs[1]?.providers.claude).toEqual({ ...savedConfigs[0]?.providers.claude, fineGrainedToolStreaming: true });
		expect(screen.getByRole("switch", { name }).getAttribute("aria-checked")).toBe("true");
	});

	it("预设模型可分别设置、刷新并恢复自动，不给不同协议的模型提供选项", async () => {
		const models = [
			{ id: "a", reasoning: true }, { id: "b", reasoning: true, thinkingProtocol: "standard" as const },
			{ id: "other", api: "openai-responses", reasoning: true },
		];
		const { savedConfigs, refreshPresetModels } = renderWithStore({ providers: {
			claude: { source: "template", api: "anthropic-messages", apiKey: "***", models },
		} });
		fireEvent.click(await screen.findByText("Claude"));
		const select = () => screen.getByRole("button", { name: "protocol:a" });
		expect(screen.queryByRole("button", { name: "protocol:other" })).toBeNull();
		fireEvent.click(select());
		fireEvent.click(await screen.findByRole("button", { name: "thinkingProtocol.adaptive" }));
		await waitFor(() => expect(select().textContent).toBe("thinkingProtocol.adaptive"));
		expect(savedConfigs[0]?.providers.claude?.models?.[1]).toEqual(models[1]);
		refreshPresetModels.mockResolvedValueOnce({ models: [{ id: "a", reasoning: true, contextWindow: 65536 }] });
		fireEvent.click(screen.getByRole("button", { name: "refreshModels" }));
		await waitFor(() => expect(savedConfigs[1]?.providers.claude?.models).toEqual([
			{ id: "a", reasoning: true, thinkingProtocol: "adaptive", contextWindow: 65536 },
		]));
		fireEvent.click(select());
		fireEvent.click(await screen.findByRole("button", { name: "thinkingProtocol.auto" }));
		await waitFor(() => expect(select().textContent).toBe("thinkingProtocol.auto"));
		expect(savedConfigs[2]?.providers.claude?.models?.[0]).not.toHaveProperty("thinkingProtocol");
	});

	it("saves a transport with a new preset and lets the user reset it without entering the key again", async () => {
		const { savedConfigs } = renderWithStore({ providers: {} });
		fireEvent.click((await screen.findAllByRole("button", { name: "addAiService" }))[0]!);
		fireEvent.click(await screen.findByRole("button", { name: /OpenAI/ }));
		fireEvent.change(screen.getByLabelText("apiKeyDirect:OpenAI"), { target: { value: "test-key" } });
		fireEvent.click(screen.getByRole("button", { name: "modelSettings.transportLabel" }));
		fireEvent.click(await screen.findByRole("button", { name: "modelSettings.transportSse" }));
		fireEvent.click(screen.getByRole("button", { name: "enable" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(savedConfigs[0]?.providers.openai?.transportPreference).toBe("sse");
		fireEvent.click(screen.getByText("OpenAI"));
		const preference = await screen.findByRole("button", { name: "modelSettings.transportLabel" });
		expect(preference.textContent).toBe("modelSettings.transportSse");
		fireEvent.click(preference);
		fireEvent.click(await screen.findByRole("button", { name: "default" }));
		await waitFor(() => expect(savedConfigs).toHaveLength(2));
		expect(savedConfigs[1]?.providers.openai).not.toHaveProperty("transportPreference");
		expect(savedConfigs[1]?.providers.openai).toMatchObject({ apiKey: "test-key", source: "template" });
	});

	it("外部托管的 Responses 端点只展示模型，不提供传输偏好", async () => {
		const { savedConfigs } = renderWithStore({ providers: {
			magpie: { source: "magpie", api: "openai-responses", models: [{ id: "managed-model" }] },
		} });
		fireEvent.click(await screen.findByText("Magpie"));
		expect(await screen.findByText("managed-model")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "modelSettings.transportLabel" })).toBeNull();
		expect(savedConfigs).toEqual([]);
	});

	it("预设模型的协议保存失败时保留原协议并提示", async () => {
		const { savedConfigs } = renderWithStore({ providers: {
			claude: { source: "template", api: "anthropic-messages", models: [{ id: "test", reasoning: true }] },
		} });
		vi.spyOn(window.tengen.models, "set").mockRejectedValueOnce(new Error("write failed"));
		fireEvent.click(await screen.findByText("Claude"));
		const select = await screen.findByRole("button", { name: "protocol:test" });
		fireEvent.click(select);
		fireEvent.click(await screen.findByRole("button", { name: "thinkingProtocol.standard" }));
		await waitFor(() => expect(notices).toContainEqual({ variant: "error", message: "thinkingProtocol.saveFailed" }));
		expect(select.textContent).toBe("thinkingProtocol.auto");
		expect(savedConfigs).toEqual([]);
	});

	it("保存预设偏好失败时提示错误并继续显示之前的偏好", async () => {
		const { savedConfigs } = renderWithStore({ providers: {
			openai: { source: "template", api: "openai-responses", transportPreference: "sse", models: [] },
		} });
		vi.spyOn(window.tengen.models, "set").mockRejectedValueOnce(new Error("write failed"));
		fireEvent.click(await screen.findByText("OpenAI"));
		const preference = await screen.findByRole("button", { name: "modelSettings.transportLabel" });
		fireEvent.click(preference);
		fireEvent.click(await screen.findByRole("button", { name: "modelSettings.transportWebSocket" }));
		await waitFor(() => expect(notices).toContainEqual({
			variant: "error", message: "modelSettings.transportSaveFailed",
		}));
		expect(preference.textContent).toBe("modelSettings.transportSse");
		expect(savedConfigs).toEqual([]);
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
