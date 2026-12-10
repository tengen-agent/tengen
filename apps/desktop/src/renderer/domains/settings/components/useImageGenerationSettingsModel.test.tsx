// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageGenerationSettingsSection } from "./ImageGenerationSettingsSection";
import { AUTO_IMAGE_PROVIDER_ID, useImageGenerationSettingsModel } from "./useImageGenerationSettingsModel";

const { openSettingsModalMock } = vi.hoisted(() => ({ openSettingsModalMock: vi.fn() }));

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("./recordSettingsUsage", () => ({ recordSettingsUsage: vi.fn() }));
vi.mock("@shared/store/atoms", () => ({ openSettingsModal: openSettingsModalMock }));

afterEach(() => {
	cleanup();
	openSettingsModalMock.mockReset();
});

describe("useImageGenerationSettingsModel", () => {
	it("lists providers by supported mode, reloads on model changes, and persists user selections", async () => {
		const persistedPatches: Array<Record<string, unknown>> = [];
		const set = vi.fn(async (patch: Record<string, unknown>) => {
			persistedPatches.push(patch);
		});
		let modelsChangedHandler: (() => void) | undefined;
		const onModelsChanged = vi.fn((handler: () => void) => {
			modelsChangedHandler = handler;
			return () => undefined;
		});
		let providers = [
			{
				id: "model-config:images-hub",
				displayName: "Images Hub",
				ownerId: "desktop-app",
				protocolVersion: 5,
				capabilities: [
					{
						operation: "generate",
						kind: "image",
						modes: ["text-to-image", "image-to-image"],
						models: [
							{
								id: "gpt-image-2",
								displayName: "GPT Image 2",
								sourceDisplayName: "Images Hub",
								modes: ["text-to-image", "image-to-image"],
							},
						],
						defaultModelId: "gpt-image-2",
					},
				],
			},
			{
				id: "model-config:text-only",
				ownerId: "desktop-app",
				protocolVersion: 5,
				capabilities: [{ operation: "generate", kind: "image", modes: ["text-to-image"] }],
			},
		];
		(window as unknown as { tengen: unknown }).tengen = {
			config: {
				get: vi.fn(async () => ({
					imageGeneration: { textToImageProviderId: "model-config:images-hub" },
				})),
				set,
			},
			media: { listProviders: vi.fn(async () => providers) },
			models: { onChanged: onModelsChanged },
			plugins: { onMediaProvidersChanged: vi.fn(() => () => undefined) },
		};

		const { result } = renderHook(() => useImageGenerationSettingsModel());
		await waitFor(() => expect(result.current.loading).toBe(false));

		expect(result.current.textToImageRouteId).toBe("model-config%3Aimages-hub::gpt-image-2");
		expect(result.current.textToImageOptions.map((option) => option.value)).toEqual([
			AUTO_IMAGE_PROVIDER_ID,
			"model-config%3Aimages-hub::gpt-image-2",
			"model-config%3Atext-only",
		]);
		expect(result.current.imageToImageOptions.map((option) => option.value)).toEqual([
			AUTO_IMAGE_PROVIDER_ID,
			"model-config%3Aimages-hub::gpt-image-2",
		]);

		await act(async () => {
			await result.current.actions.setImageToImageRoute("model-config%3Aimages-hub::gpt-image-2");
		});
		await act(async () => {
			await result.current.actions.setTextToImageRoute(AUTO_IMAGE_PROVIDER_ID);
		});
		expect(persistedPatches).toEqual([
			{ imageGeneration: { imageToImageProviderId: "model-config:images-hub", imageToImageModelId: "gpt-image-2" } },
			{ imageGeneration: { textToImageProviderId: null, textToImageModelId: null } },
		]);

		providers = [
			...providers,
			{
				id: "model-config:gemini-img",
				displayName: "Gemini Images",
				ownerId: "desktop-app",
				protocolVersion: 5,
				capabilities: [
					{
						operation: "generate",
						kind: "image",
						modes: ["text-to-image"],
						models: [
							{
								id: "gemini-2.5-flash-image",
								displayName: "Gemini 2.5 Flash Image",
								sourceDisplayName: "Gemini Images",
								modes: ["text-to-image"],
							},
						],
						defaultModelId: "gemini-2.5-flash-image",
					},
				],
			},
		];
		await act(async () => {
			modelsChangedHandler?.();
		});
		await waitFor(() =>
			expect(result.current.textToImageOptions).toContainEqual({
				value: "model-config%3Agemini-img::gemini-2.5-flash-image",
				label: "Gemini Images · Gemini 2.5 Flash Image",
			}),
		);
	});

	it("keeps a missing saved provider visible as unavailable", async () => {
		(window as unknown as { tengen: unknown }).tengen = {
			config: {
				get: vi.fn(async () => ({ imageGeneration: { textToImageProviderId: "missing:images" } })),
				set: vi.fn(async () => undefined),
			},
			media: { listProviders: vi.fn(async () => []) },
			plugins: { onMediaProvidersChanged: vi.fn(() => () => undefined) },
		};
		const { result } = renderHook(() => useImageGenerationSettingsModel());
		await waitFor(() => expect(result.current.loading).toBe(false));

		expect(result.current.textToImageOptions).toContainEqual({
			value: "missing%3Aimages",
			label: "missing:images (agentSettings.imageGeneration.unavailable)",
		});
	});

	it("renders only text-to-image / image-to-image selectors and jumps to Models settings", async () => {
		(window as unknown as { tengen: unknown }).tengen = {
			config: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) },
			media: { listProviders: vi.fn(async () => []) },
			plugins: { onMediaProvidersChanged: vi.fn(() => () => undefined) },
		};

		function Harness(): JSX.Element {
			return <ImageGenerationSettingsSection model={useImageGenerationSettingsModel()} />;
		}

		render(<Harness />);
		await waitFor(() => expect(screen.queryByText("agentSettings.imageGeneration.loading")).toBeNull());

		expect(screen.getByText("agentSettings.imageGeneration.textToImage")).toBeTruthy();
		expect(screen.getByText("agentSettings.imageGeneration.imageToImage")).toBeTruthy();
		expect(screen.queryByText("agentSettings.imageGeneration.custom.title")).toBeNull();
		expect(screen.queryByText("agentSettings.imageGeneration.custom.add")).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "agentSettings.imageGeneration.manageInModels" }));
		expect(openSettingsModalMock).toHaveBeenCalledWith({ tab: "models", section: "models-providers" });
	});
});
