// @vitest-environment jsdom
import type { ModelsConfigData } from "@preload/api.js";
import { localModelsConfigAtom } from "@shared/store/model-catalog";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider as JotaiProvider } from "jotai";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelsProviderDialog } from "./ModelsProviderDialog";
import { useModelsSettingsModel } from "./useModelsSettingsModel";

vi.mock("react-i18next", () => {
	const translation = { t: (key: string) => key, i18n: { language: "zh-CN" } };
	return { useTranslation: () => translation };
});
vi.mock("./recordSettingsUsage", () => ({ recordSettingsUsage: vi.fn() }));
vi.mock("@shared/store/toast-atoms", () => ({ showToast: vi.fn() }));
vi.mock("@shared/store/model-catalog", async () => {
	const { atom } = await import("jotai");
	return {
		localModelsConfigAtom: atom<ModelsConfigData | null>({ providers: {} }),
		modelCatalog: { revalidate: vi.fn(async () => undefined) },
	};
});

function EditHarness({ editProviderName }: { editProviderName: string }): JSX.Element {
	const model = useModelsSettingsModel();
	useEffect(() => {
		model.onStartEditProvider(editProviderName);
		// 只在首次挂载时打开编辑弹窗。
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [editProviderName]);
	return <ModelsProviderDialog model={model} />;
}

function renderEditDialog(initialConfig: ModelsConfigData, editProviderName: string) {
	const store = createStore();
	store.set(localModelsConfigAtom, initialConfig);

	const savedConfigs: ModelsConfigData[] = [];
	(window as unknown as { tengen: unknown }).tengen = {
		models: {
			set: async (next: ModelsConfigData) => {
				savedConfigs.push(next);
				store.set(localModelsConfigAtom, next);
			},
			copyApiKey: async () => true,
		},
	};

	const view = render(
		<JotaiProvider store={store}>
			<EditHarness editProviderName={editProviderName} />
		</JotaiProvider>,
	);

	return { store, savedConfigs, ...view };
}

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("端点传输偏好", () => {
	it("Messages 端点默认开启细粒度流式传输，关闭后重新编辑保留，换协议后清除", async () => {
		const name = "modelSettings.fineGrainedToolStreaming";
		const initial = { providers: { primary: { api: "anthropic-messages" }, other: { api: "anthropic-messages" } } };
		const first = renderEditDialog(initial, "primary");
		const toggle = await screen.findByRole("switch", { name });
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(toggle);
		fireEvent.click(screen.getByRole("button", { name: "save" }));
		await waitFor(() => expect(first.savedConfigs).toHaveLength(1));
		const saved = first.savedConfigs[0]!;
		expect(saved.providers.primary?.fineGrainedToolStreaming).toBe(false);
		expect(saved.providers.other).toEqual(initial.providers.other);
		first.unmount();
		const second = renderEditDialog(saved, "primary");
		expect((await screen.findByRole("switch", { name })).getAttribute("aria-checked")).toBe("false");
		fireEvent.click(screen.getByRole("button", { name: "apiType" }));
		fireEvent.click(await screen.findByRole("button", { name: "modelApi.openai-responses" }));
		expect(screen.queryByRole("switch", { name })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "save" }));
		await waitFor(() => expect(second.savedConfigs).toHaveLength(1));
		expect(second.savedConfigs[0]?.providers.primary).not.toHaveProperty("fineGrainedToolStreaming");
	});

	it.each(["azure-openai-responses", "nvidia-openai-responses", "anthropic-messages"])(
		"切换到 %s 时隐藏并清除传输偏好，不改动其他端点",
		async (api) => {
			const { savedConfigs } = renderEditDialog({ providers: {
				primary: { api: "openai-responses", transportPreference: "prefer-websocket", apiKey: "***" },
				second: { api: "openai-responses", transportPreference: "sse" },
			} }, "primary");
			const transport = await screen.findByRole("button", { name: "modelSettings.transportLabel" });
			expect(transport.textContent).toBe("modelSettings.transportWebSocket");
			fireEvent.click(screen.getByRole("button", { name: "apiType" }));
			expect(screen.getAllByRole("separator")).toHaveLength(3);
			fireEvent.click(await screen.findByRole("button", { name: `modelApi.${api}` }));
			expect(screen.queryByRole("button", { name: "modelSettings.transportLabel" })).toBeNull();
			fireEvent.click(screen.getByRole("button", { name: "save" }));
			await waitFor(() => expect(savedConfigs).toHaveLength(1));
			expect(savedConfigs[0]?.providers.primary).toMatchObject({ api, apiKey: "***" });
			expect(savedConfigs[0]?.providers.primary).not.toHaveProperty("transportPreference");
			expect(savedConfigs[0]?.providers.second?.transportPreference).toBe("sse");
		},
	);

	it("旧端点未配置时自适应版本段显示为开启，关闭后重新编辑保留，换到 Messages 后隐藏并清除", async () => {
		const name = "modelSettings.autoVersionPath";
		const initial = {
			providers: {
				primary: { api: "openai-completions", baseUrl: "https://gw.example.com" },
				other: { api: "openai-completions", baseUrl: "https://other.example.com" },
			},
		};
		const first = renderEditDialog(initial, "primary");
		const toggle = await screen.findByRole("switch", { name });
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(toggle);
		fireEvent.click(screen.getByRole("button", { name: "save" }));
		await waitFor(() => expect(first.savedConfigs).toHaveLength(1));
		const saved = first.savedConfigs[0]!;
		expect(saved.providers.primary?.autoVersionPath).toBe(false);
		expect(saved.providers.other).toEqual(initial.providers.other);
		first.unmount();

		const second = renderEditDialog(saved, "primary");
		expect((await screen.findByRole("switch", { name })).getAttribute("aria-checked")).toBe("false");
		fireEvent.click(screen.getByRole("button", { name: "apiType" }));
		fireEvent.click(await screen.findByRole("button", { name: "modelApi.anthropic-messages" }));
		expect(screen.queryByRole("switch", { name })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "save" }));
		await waitFor(() => expect(second.savedConfigs).toHaveLength(1));
		expect(second.savedConfigs[0]?.providers.primary).not.toHaveProperty("autoVersionPath");
	});

	it("旧 Codex 端点必须重新选择协议，不把旧凭据转给新协议", async () => {
		const { savedConfigs } = renderEditDialog({ providers: {
			legacy: { api: "openai-codex-responses", apiKey: "***", credentialRef: "old-reference" },
		} }, "legacy");
		expect((await screen.findByRole("alert")).textContent).toBe("modelSettings.removedCodexHint");
		expect((screen.getByRole("button", { name: "save" }) as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "apiType" }));
		expect(screen.queryByText(/openai-codex-responses/)).toBeNull();
		fireEvent.click(await screen.findByRole("button", { name: "modelApi.openai-responses" }));
		expect(screen.getByRole("button", { name: "modelSettings.transportLabel" }).textContent).toBe("default");
		fireEvent.click(screen.getByRole("button", { name: "save" }));
		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		const provider = savedConfigs[0]?.providers.legacy;
		expect(provider?.api).toBe("openai-responses");
		expect(provider?.credentialRef).toBeUndefined();
		expect(provider?.apiKey).toBeUndefined();
		expect(provider).not.toHaveProperty("transportPreference");
	});
});

describe("ModelsProviderDialog key-value headers editor", () => {
	it("edits, adds, and removes header rows and saves them as a record", async () => {
		const { savedConfigs } = renderEditDialog(
			{
				providers: {
					Load: {
						api: "openai-responses",
						baseUrl: "https://ai-load.example.com/v1",
						headers: { "X-Existing": "old-val" },
						models: [],
					},
				},
			},
			"Load",
		);

		const dialog = await screen.findByRole("dialog");
		expect((within(dialog).getByDisplayValue("X-Existing") as HTMLInputElement).value).toBe("X-Existing");
		expect((within(dialog).getByDisplayValue("old-val") as HTMLInputElement).value).toBe("old-val");

		// 修改现有值，新增一行自定义请求头，再保存。
		fireEvent.change(within(dialog).getByDisplayValue("old-val"), { target: { value: "new-val" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "addHeader" }));

		const keyInputs = within(dialog).getAllByPlaceholderText("headerKeyPlaceholder");
		const valueInputs = within(dialog).getAllByPlaceholderText("headerValuePlaceholder");
		expect(keyInputs).toHaveLength(2);
		fireEvent.change(keyInputs[1] as HTMLInputElement, { target: { value: "X-Trace" } });
		fireEvent.change(valueInputs[1] as HTMLInputElement, { target: { value: "abc-123" } });

		// 删除第一条已有请求头。
		const removeButtons = within(dialog).getAllByRole("button", { name: "removeHeader" });
		fireEvent.click(removeButtons[0] as HTMLElement);
		expect(within(dialog).queryByDisplayValue("X-Existing")).toBeNull();

		fireEvent.click(within(dialog).getByRole("button", { name: "save" }));

		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers.Load?.headers).toEqual({ "X-Trace": "abc-123" });
	});

	it("quick-adds common headers from the dropdown menu without duplicating", async () => {
		const user = userEvent.setup();
		const { savedConfigs } = renderEditDialog(
			{
				providers: {
					Load: {
						api: "openai-responses",
						baseUrl: "https://ai-load.example.com/v1",
						models: [],
					},
				},
			},
			"Load",
		);

		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "addCommonHeader" }));
		await user.click(await screen.findByRole("menuitem", { name: /User-Agent/ }));

		expect((within(dialog).getByDisplayValue("User-Agent") as HTMLInputElement).value).toBe("User-Agent");
		expect((within(dialog).getByDisplayValue("Tengen") as HTMLInputElement).value).toBe("Tengen");

		// 再次选择 User-Agent 不会重复新增一行。
		await user.click(within(dialog).getByRole("button", { name: "addCommonHeader" }));
		await user.click(await screen.findByRole("menuitem", { name: /User-Agent/ }));
		expect(within(dialog).getAllByPlaceholderText("headerKeyPlaceholder")).toHaveLength(1);

		fireEvent.click(within(dialog).getByRole("button", { name: "save" }));
		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers.Load?.headers).toEqual({ "User-Agent": "Tengen" });
	});

	it("imports headers from JSON with validation and copies current headers as JSON", async () => {
		const copiedTexts: string[] = [];
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					copiedTexts.push(text);
				},
			},
		});

		const { savedConfigs } = renderEditDialog(
			{
				providers: {
					Load: {
						api: "openai-responses",
						baseUrl: "https://ai-load.example.com/v1",
						models: [],
					},
				},
			},
			"Load",
		);

		const dialog = await screen.findByRole("dialog");
		fireEvent.click(within(dialog).getByRole("button", { name: "importHeadersJson" }));

		const jsonInput = within(dialog).getByLabelText("importHeadersJson");
		fireEvent.change(jsonInput, { target: { value: "{invalid" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "applyImportJson" }));
		expect(within(dialog).getByText("headersJsonInvalid")).toBeTruthy();

		fireEvent.change(jsonInput, {
			target: { value: '{"User-Agent": "pi (win32)", "X-Title": "Tengen"}' },
		});
		fireEvent.click(within(dialog).getByRole("button", { name: "applyImportJson" }));

		expect(within(dialog).queryByLabelText("importHeadersJson")).toBeNull();
		expect(within(dialog).getByDisplayValue("pi (win32)")).toBeTruthy();
		expect(within(dialog).getByDisplayValue("X-Title")).toBeTruthy();

		fireEvent.click(within(dialog).getByRole("button", { name: "copyHeadersJson" }));
		await waitFor(() => expect(copiedTexts).toHaveLength(1));
		expect(JSON.parse(copiedTexts[0] ?? "{}")).toEqual({
			"User-Agent": "pi (win32)",
			"X-Title": "Tengen",
		});

		fireEvent.click(within(dialog).getByRole("button", { name: "save" }));
		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers.Load?.headers).toEqual({
			"User-Agent": "pi (win32)",
			"X-Title": "Tengen",
		});
	});

	it("omits the legacy authHeader checkbox and saves an environment variable key directly", async () => {
		const { savedConfigs } = renderEditDialog(
			{
				providers: {
					CC: {
						api: "anthropic-messages",
						baseUrl: "https://cc.example.com/v1",
						models: [],
					},
				},
			},
			"CC",
		);

		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByText("useAuthHeader")).toBeNull();

		const apiKeyInput = within(dialog).getByPlaceholderText("apiKeyPlaceholder");
		fireEvent.change(apiKeyInput, { target: { value: "CC_CUSTOM_API_KEY" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "save" }));

		await waitFor(() => expect(savedConfigs).toHaveLength(1));
		expect(savedConfigs[0]?.providers.CC?.apiKey).toBe("CC_CUSTOM_API_KEY");
	});
});
