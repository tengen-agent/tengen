import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobManager } from "../jobs/job-manager.js";
import type { ModelsConfig } from "../models/model-settings-service.js";
import { MediaArtifactStore } from "./media-artifact-store.js";
import { MediaProviderRegistry } from "./media-provider-registry.js";
import {
	MODEL_CONFIG_IMAGE_PROVIDER_ID_PREFIX,
	ModelConfigImageProviderBridge,
	modelConfigImageProviderId,
} from "./model-config-image-provider-bridge.js";

vi.mock("electron", () => ({ app: {}, safeStorage: { isEncryptionAvailable: () => false } }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const API_KEY = "sk-model-bridge-secret-987654";
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const ownerId = "image-gen";
const signal = new AbortController().signal;

interface RecordedRequest {
	providerId: string;
	url: string;
	method: string;
	headers: Record<string, string>;
	body: BodyInit | null | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("ModelConfigImageProviderBridge", () => {
	let artifacts: MediaArtifactStore;
	let registry: MediaProviderRegistry;
	let currentConfig: ModelsConfig;
	let credentialsMap: Map<string, string>;
	let requests: RecordedRequest[];
	let nextResponse: (req: RecordedRequest) => Response;

	function createBridge(env: Record<string, string | undefined> = {}): ModelConfigImageProviderBridge {
		return new ModelConfigImageProviderBridge(registry, artifacts, {
			readConfig: () => currentConfig,
			credentials: {
				get: (ref) => credentialsMap.get(ref),
			},
			fetchForProvider: (providerId) => async (url, init) => {
				const record: RecordedRequest = {
					providerId,
					url,
					method: init.method ?? "GET",
					headers: (init.headers as Record<string, string>) ?? {},
					body: init.body,
				};
				requests.push(record);
				return nextResponse(record);
			},
			env,
		});
	}

	beforeEach(() => {
		artifacts = new MediaArtifactStore();
		registry = new MediaProviderRegistry(new JobManager());
		currentConfig = { providers: {} };
		credentialsMap = new Map([["cred-load", API_KEY]]);
		requests = [];
		nextResponse = () => jsonResponse({ data: [{ b64_json: PNG_BASE64 }] });
	});

	afterEach(() => {
		artifacts.dispose();
	});

	it("registers only enabled providers with image-capable models and omits secrets from descriptors", () => {
		currentConfig = {
			providers: {
				Load: {
					displayName: "Load Gateway",
					baseUrl: "https://ai-load.example.com/v1/",
					credentialRef: "cred-load",
					headers: { "User-Agent": "Tengen", "X-Title": "Tengen" },
					models: [
						{ id: "gpt-5", name: "GPT-5" },
						{
							id: "img-fast",
							modelId: "gpt-image-1",
							name: "Image Fast",
							imageGeneration: { textToImage: true },
						},
						{
							id: "img-edit",
							name: "Image Edit",
							imageGeneration: { textToImage: true, imageToImage: true },
						},
					],
				},
				DisabledOne: {
					disabled: true,
					baseUrl: "https://disabled.example.com/v1",
					models: [{ id: "flux", imageGeneration: { textToImage: true } }],
				},
				ChatOnly: {
					baseUrl: "https://chat.example.com/v1",
					models: [{ id: "deepseek-chat" }],
				},
				UnsafeUrl: {
					baseUrl: "https://user:pass@bad.example.com/v1",
					models: [{ id: "flux", imageGeneration: { textToImage: true } }],
				},
			},
		};

		const bridge = createBridge();
		bridge.sync();

		const providers = registry.listProviders();
		expect(providers).toHaveLength(1);
		expect(providers[0]).toMatchObject({
			id: modelConfigImageProviderId("Load"),
			ownerId: "desktop-app",
			displayName: "Load Gateway",
		});
		expect(providers[0]?.id.startsWith(MODEL_CONFIG_IMAGE_PROVIDER_ID_PREFIX)).toBe(true);
		expect(providers[0]?.capabilities[0]).toMatchObject({
			operation: "generate",
			kind: "image",
			modes: ["text-to-image", "image-to-image"],
			defaultModelId: "img-fast",
			models: [
				{ id: "img-fast", displayName: "Image Fast", sourceDisplayName: "Load Gateway", modes: ["text-to-image"] },
				{
					id: "img-edit",
					displayName: "Image Edit",
					sourceDisplayName: "Load Gateway",
					modes: ["text-to-image", "image-to-image"],
				},
			],
		});
		expect(JSON.stringify(providers)).not.toContain(API_KEY);
	});

	it("forwards provider headers, vault API key, and upstream modelId on generate and edit requests", async () => {
		currentConfig = {
			providers: {
				Load: {
					baseUrl: "https://ai-load.example.com/v1",
					credentialRef: "cred-load",
					headers: { "User-Agent": "Tengen", "X-Title": "MyApp", "Content-Type": "text/plain" },
					models: [
						{
							id: "alias-img",
							modelId: "gpt-image-1",
							imageGeneration: { textToImage: true, imageToImage: true },
						},
					],
				},
			},
		};
		const bridge = createBridge();
		bridge.sync();

		// 1) 文生图：复用 baseUrl、Vault API Key、自定义请求头，并把路由 id 映射成上游 modelId。
		const genJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("Load"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "alias-img",
				prompt: "a red fox",
				inputs: [],
			},
			signal,
		);
		expect(genJob.status).toBe("succeeded");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe("https://ai-load.example.com/v1/images/generations");
		expect(requests[0]?.headers).toEqual({
			"User-Agent": "Tengen",
			"X-Title": "MyApp",
			"Content-Type": "application/json",
			Authorization: `Bearer ${API_KEY}`,
		});
		expect(JSON.parse(String(requests[0]?.body))).toMatchObject({
			model: "gpt-image-1",
			prompt: "a red fox",
		});

		// 2) 图生图：FormData 不被自定义 Content-Type 覆盖，其他请求头正常透传。
		vi.spyOn(artifacts, "resolveInput").mockResolvedValue({ data: Buffer.from("png-bytes"), mimeType: "image/png" });
		const editJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("Load"),
				operation: "generate",
				kind: "image",
				mode: "image-to-image",
				modelId: "alias-img",
				prompt: "add a hat",
				inputs: [{ kind: "image", source: { type: "workspace-file", path: "/tmp/in.png" } }],
			},
			signal,
		);
		expect(editJob.status).toBe("succeeded");
		expect(requests).toHaveLength(2);
		expect(requests[1]?.url).toBe("https://ai-load.example.com/v1/images/edits");
		expect(requests[1]?.headers).toEqual({
			"User-Agent": "Tengen",
			"X-Title": "MyApp",
			Authorization: `Bearer ${API_KEY}`,
		});
		expect(requests[1]?.body).toBeInstanceOf(FormData);
	});

	it("supports keyless local endpoints and fails cleanly when a stored credential cannot be decrypted", async () => {
		currentConfig = {
			providers: {
				LocalNoAuth: {
					baseUrl: "http://127.0.0.1:8188/v1",
					models: [{ id: "local-flux", imageGeneration: { textToImage: true } }],
				},
				BrokenVault: {
					baseUrl: "https://api.example.com/v1",
					credentialRef: "missing-cred",
					models: [{ id: "gpt-image-1", imageGeneration: { textToImage: true } }],
				},
			},
		};
		const bridge = createBridge();
		bridge.sync();

		const localJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("LocalNoAuth"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "local-flux",
				prompt: "sunset",
				inputs: [],
			},
			signal,
		);
		expect(localJob.status).toBe("succeeded");
		expect(requests[0]?.headers.Authorization).toBeUndefined();

		const brokenJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("BrokenVault"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "gpt-image-1",
				prompt: "sunset",
				inputs: [],
			},
			signal,
		);
		expect(brokenJob.status).toBe("failed");
		expect(brokenJob.error?.code).toBe("unauthenticated");
	});

	it("updates and disposes registrations when models.json changes", () => {
		currentConfig = {
			providers: {
				Load: {
					baseUrl: "https://ai-load.example.com/v1",
					credentialRef: "cred-load",
					models: [{ id: "img-a", imageGeneration: { textToImage: true } }],
				},
			},
		};
		const bridge = createBridge();
		bridge.sync();
		expect(registry.listProviders()).toHaveLength(1);

		// 停用服务商后立刻从媒体 Registry 卸载。
		currentConfig = {
			providers: {
				Load: {
					...currentConfig.providers.Load,
					disabled: true,
				},
			},
		};
		bridge.sync();
		expect(registry.listProviders()).toHaveLength(0);

		// 重新启用并新增模型后恢复注册。
		currentConfig = {
			providers: {
				Load: {
					baseUrl: "https://ai-load.example.com/v1",
					credentialRef: "cred-load",
					models: [
						{ id: "img-a", imageGeneration: { textToImage: true } },
						{ id: "img-b", imageGeneration: { imageToImage: true } },
					],
				},
			},
		};
		bridge.sync();
		const cap = registry.listProviders()[0]?.capabilities[0];
		expect(cap?.operation === "generate" ? cap.models?.map((m) => m.id) : []).toEqual(["img-a", "img-b"]);
	});

	it("infers google-gemini from google-generative-ai api, supports per-model protocol override, and resolves env var keys", async () => {
		currentConfig = {
			providers: {
				GeminiNative: {
					api: "google-generative-ai",
					baseUrl: "https://generativelanguage.googleapis.com/v1beta",
					apiKey: "GEMINI_IMG_TOKEN",
					models: [
						{
							id: "gemini-2.5-flash-image",
							imageGeneration: { textToImage: true, imageToImage: true },
						},
						{
							id: "gpt-resp-override",
							imageGeneration: { textToImage: true, protocol: "openai-responses" },
						},
					],
				},
				EnvDollar: {
					baseUrl: "https://relay.example.com/v1",
					apiKey: "$RELAY_IMG_KEY",
					models: [{ id: "gpt-image-1.5", imageGeneration: { textToImage: true } }],
				},
			},
		};
		const bridge = createBridge({
			GEMINI_IMG_TOKEN: "gem-secret-from-env",
			RELAY_IMG_KEY: "relay-secret-from-env",
		});
		bridge.sync();

		nextResponse = (req) => {
			if (req.url.includes(":generateContent")) {
				return jsonResponse({
					candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_BASE64 } }] } }],
				});
			}
			if (req.url.endsWith("/responses")) {
				return jsonResponse({
					status: "completed",
					output: [{ type: "image_generation_call", result: PNG_BASE64 }],
				});
			}
			return jsonResponse({ data: [{ b64_json: PNG_BASE64 }] });
		};

		const geminiJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("GeminiNative"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "gemini-2.5-flash-image",
				prompt: "mountain sunrise",
				inputs: [],
			},
			signal,
		);
		expect(geminiJob.status).toBe("succeeded");
		expect(requests[0]?.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent",
		);
		expect(requests[0]?.headers["x-goog-api-key"]).toBe("gem-secret-from-env");

		const overrideJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("GeminiNative"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "gpt-resp-override",
				prompt: "neon logo",
				inputs: [],
			},
			signal,
		);
		expect(overrideJob.status).toBe("succeeded");
		expect(requests[1]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/responses");
		expect(requests[1]?.headers.Authorization).toBe("Bearer gem-secret-from-env");

		const envDollarJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("EnvDollar"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "gpt-image-1.5",
				prompt: "minimal icon",
				inputs: [],
			},
			signal,
		);
		expect(envDollarJob.status).toBe("succeeded");
		expect(requests.map((request) => request.providerId)).toEqual(["GeminiNative", "GeminiNative", "EnvDollar"]);
		expect(requests[2]?.headers.Authorization).toBe("Bearer relay-secret-from-env");
	});

	it("infers protocols for dedicated image-only endpoint apis (openai-images and google-gemini-images)", async () => {
		currentConfig = {
			providers: {
				OpenAiImgOnly: {
					api: "openai-images",
					baseUrl: "https://images.example.com/v1",
					credentialRef: "cred-load",
					models: [{ id: "gpt-image-2", imageGeneration: { textToImage: true } }],
				},
				GeminiImgOnly: {
					api: "google-gemini-images",
					baseUrl: "https://generativelanguage.googleapis.com/v1beta",
					credentialRef: "cred-load",
					models: [{ id: "gemini-2.5-flash-image", imageGeneration: { textToImage: true, imageToImage: true } }],
				},
			},
		};
		const bridge = createBridge();
		bridge.sync();

		nextResponse = (req) => {
			if (req.url.includes(":generateContent")) {
				return jsonResponse({
					candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_BASE64 } }] } }],
				});
			}
			return jsonResponse({ data: [{ b64_json: PNG_BASE64 }] });
		};

		const oaiJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("OpenAiImgOnly"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "gpt-image-2",
				prompt: "cyberpunk skyline",
				inputs: [],
			},
			signal,
		);
		expect(oaiJob.status).toBe("succeeded");
		expect(requests[0]?.url).toBe("https://images.example.com/v1/images/generations");
		expect(requests[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);

		const geminiJob = await registry.submit(
			{
				ownerId,
				providerId: modelConfigImageProviderId("GeminiImgOnly"),
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "gemini-2.5-flash-image",
				prompt: "botanical sketch",
				inputs: [],
			},
			signal,
		);
		expect(geminiJob.status).toBe("succeeded");
		expect(requests[1]?.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent",
		);
		expect(requests[1]?.headers["x-goog-api-key"]).toBe(API_KEY);
	});
});
