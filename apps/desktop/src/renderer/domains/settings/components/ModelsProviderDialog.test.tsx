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
