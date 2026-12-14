import type { ImageGenerationProtocol } from "@tengen/runtime-node/image-generation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobManager } from "../jobs/job-manager.js";
import { MediaArtifactStore } from "./media-artifact-store.js";
import { MediaProviderRegistry } from "./media-provider-registry.js";
import { modelConfigImageProviderId } from "./model-config-image-provider-bridge.js";
import { createOpenAiCompatibleMultiModelImageProvider } from "./openai-compatible-image-provider.js";

const API_KEY = "sk-protocol-test-secret-0001";
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const ownerId = "image-gen";
const signal = new AbortController().signal;

interface RecordedRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: BodyInit | null | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("multi-protocol image generation adapters", () => {
	let artifacts: MediaArtifactStore;
	let registry: MediaProviderRegistry;
	let requests: RecordedRequest[];
	let nextResponse: (req: RecordedRequest) => Response;

	const fetchMock = async (url: string, init: RequestInit): Promise<Response> => {
		const record: RecordedRequest = {
			url,
			method: init.method ?? "GET",
			headers: (init.headers as Record<string, string>) ?? {},
			body: init.body,
		};
		requests.push(record);
		return nextResponse(record);
	};

	const registerSingleModelProvider = (config: {
		id: string;
		name: string;
		protocol: ImageGenerationProtocol;
		baseUrl: string;
		model: string;
		supportsTextToImage: boolean;
		supportsImageToImage: boolean;
	}) => {
		const providerId = modelConfigImageProviderId(config.id);
		registry.registerProvider(
			createOpenAiCompatibleMultiModelImageProvider(
				artifacts,
				{
					providerId,
					displayName: config.name,
					protocol: config.protocol,
					baseUrl: config.baseUrl,
					models: [
						{
							id: config.model,
							displayName: config.model,
							protocol: config.protocol,
							supportsTextToImage: config.supportsTextToImage,
							supportsImageToImage: config.supportsImageToImage,
						},
					],
					requireApiKey: true,
				},
				() => API_KEY,
				fetchMock,
			),
		);
		return providerId;
	};

	beforeEach(() => {
		artifacts = new MediaArtifactStore();
		registry = new MediaProviderRegistry(new JobManager());
		requests = [];
		nextResponse = () => jsonResponse({ data: [{ b64_json: PNG_BASE64 }] });
	});

	afterEach(() => {
		artifacts.dispose();
	});

	describe("openai-images protocol", () => {
		it("forwards optional 2025-2026 fields on text-to-image only when explicitly provided", async () => {
			const providerId = registerSingleModelProvider({
				id: "oai-1",
				name: "OpenAI Images",
				protocol: "openai-images",
				baseUrl: "https://api.openai.com/v1",
				model: "gpt-image-1.5",
				supportsTextToImage: true,
				supportsImageToImage: true,
			});

			const job = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "text-to-image",
					prompt: "a transparent glass apple",
					aspectRatio: "16:9",
					quality: "high",
					background: "transparent",
					outputFormat: "webp",
					inputs: [],
				},
				signal,
			);

			expect(job.status).toBe("succeeded");
			expect(requests[0]?.url).toBe("https://api.openai.com/v1/images/generations");
			expect(JSON.parse(String(requests[0]?.body))).toEqual({
				model: "gpt-image-1.5",
				prompt: "a transparent glass apple",
				n: 1,
				size: "1536x1024",
				quality: "high",
				background: "transparent",
				output_format: "webp",
			});
		});

		it("sends image[] for multi-image edits along with mask and input_fidelity", async () => {
			const providerId = registerSingleModelProvider({
				id: "oai-multi",
				name: "OpenAI Multi",
				protocol: "openai-images",
				baseUrl: "https://api.openai.com/v1",
				model: "gpt-image-1.5",
				supportsTextToImage: false,
				supportsImageToImage: true,
			});
			vi.spyOn(artifacts, "resolveInput").mockResolvedValue({
				data: Buffer.from("img-data"),
				mimeType: "image/png",
			});

			const job = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "image-to-image",
					prompt: "combine both subjects in the masked region",
					quality: "high",
					background: "transparent",
					outputFormat: "png",
					inputFidelity: "high",
					inputs: [
						{ kind: "image", source: { type: "workspace-file", path: "/tmp/ref1.png" } },
						{ kind: "image", source: { type: "workspace-file", path: "/tmp/ref2.png" } },
						{ role: "mask", kind: "image", source: { type: "workspace-file", path: "/tmp/mask.png" } },
					],
				},
				signal,
			);

			expect(job.status).toBe("succeeded");
			expect(requests[0]?.url).toBe("https://api.openai.com/v1/images/edits");
			const form = requests[0]?.body as FormData;
			expect(form.get("image")).toBeNull();
			expect(form.getAll("image[]")).toHaveLength(2);
			expect(form.get("mask")).toBeInstanceOf(Blob);
			expect(form.get("input_fidelity")).toBe("high");
			expect(form.get("quality")).toBe("high");
			expect(form.get("background")).toBe("transparent");
			expect(form.get("output_format")).toBe("png");
		});

		it("rejects more than 16 references or more than 1 mask before making network calls", async () => {
			const providerId = registerSingleModelProvider({
				id: "oai-limit",
				name: "OpenAI Limit",
				protocol: "openai-images",
				baseUrl: "https://api.openai.com/v1",
				model: "gpt-image-1.5",
				supportsTextToImage: false,
				supportsImageToImage: true,
			});

			const overLimitJob = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "image-to-image",
					prompt: "merge",
					inputs: Array.from({ length: 17 }, (_, index) => ({
						kind: "image" as const,
						source: { type: "workspace-file" as const, path: `/tmp/ref-${index}.png` },
					})),
				},
				signal,
			);
			expect(overLimitJob.status).toBe("failed");
			expect(overLimitJob.error?.code).toBe("invalid-request");

			const twoMasksJob = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "image-to-image",
					prompt: "merge",
					inputs: [
						{ kind: "image", source: { type: "workspace-file", path: "/tmp/ref.png" } },
						{ role: "mask", kind: "image", source: { type: "workspace-file", path: "/tmp/m1.png" } },
						{ role: "mask", kind: "image", source: { type: "workspace-file", path: "/tmp/m2.png" } },
					],
				},
				signal,
			);
			expect(twoMasksJob.status).toBe("failed");
			expect(twoMasksJob.error?.code).toBe("invalid-request");
			expect(requests).toHaveLength(0);
		});
	});

	describe("google-gemini protocol", () => {
		it("appends /v1beta when omitted, sends x-goog-api-key, inlineData references, and imageConfig", async () => {
			nextResponse = () =>
				jsonResponse({
					candidates: [
						{
							finishReason: "STOP",
							content: {
								parts: [
									{ text: "Here is your image." },
									{ inlineData: { mimeType: "image/png", data: PNG_BASE64 } },
								],
							},
						},
					],
				});

			const providerId = registerSingleModelProvider({
				id: "gem-1",
				name: "Gemini Images",
				protocol: "google-gemini",
				baseUrl: "https://generativelanguage.googleapis.com",
				model: "models/gemini-2.5-flash-image",
				supportsTextToImage: true,
				supportsImageToImage: true,
			});
			vi.spyOn(artifacts, "resolveInput").mockResolvedValue({
				data: Buffer.from("ref-bytes"),
				mimeType: "image/jpeg",
			});

			const job = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "image-to-image",
					prompt: "turn into watercolor",
					aspectRatio: "16:9",
					quality: "max",
					inputs: [
						{ kind: "image", source: { type: "workspace-file", path: "/tmp/r1.jpg" } },
						{ kind: "image", source: { type: "workspace-file", path: "/tmp/r2.jpg" } },
					],
				},
				signal,
			);

			expect(job.status).toBe("succeeded");
			expect(job.artifacts[0]?.mimeType).toBe("image/png");
			expect(requests[0]?.url).toBe(
				"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent",
			);
			expect(requests[0]?.headers).toEqual({
				"Content-Type": "application/json",
				"x-goog-api-key": API_KEY,
			});
			expect(JSON.parse(String(requests[0]?.body))).toEqual({
				contents: [
					{
						role: "user",
						parts: [
							{ inlineData: { mimeType: "image/jpeg", data: Buffer.from("ref-bytes").toString("base64") } },
							{ inlineData: { mimeType: "image/jpeg", data: Buffer.from("ref-bytes").toString("base64") } },
							{ text: "turn into watercolor" },
						],
					},
				],
				generationConfig: {
					responseModalities: ["IMAGE"],
					imageConfig: {
						aspectRatio: "16:9",
						imageSize: "4K",
					},
				},
			});
		});

		it("preserves existing /v1beta segment, respects explicit Authorization header, and maps safety blocks", async () => {
			nextResponse = () => jsonResponse({ promptFeedback: { blockReason: "SAFETY" } });

			const provider = createOpenAiCompatibleMultiModelImageProvider(
				artifacts,
				{
					providerId: "model-config:gemini-proxy",
					displayName: "Gemini Proxy",
					protocol: "google-gemini",
					baseUrl: "https://proxy.example.com/v1beta/",
					headers: { Authorization: "Bearer custom-proxy-token" },
					requireApiKey: false,
					models: [
						{
							id: "gemini-3-pro-image-preview",
							displayName: "Gemini 3 Pro Image",
							supportsTextToImage: true,
							supportsImageToImage: true,
						},
					],
				},
				() => API_KEY,
				fetchMock,
			);
			registry.registerProvider(provider);

			const blockedJob = await registry.submit(
				{
					ownerId,
					providerId: "model-config:gemini-proxy",
					operation: "generate",
					kind: "image",
					mode: "text-to-image",
					modelId: "gemini-3-pro-image-preview",
					prompt: "blocked prompt",
					inputs: [],
				},
				signal,
			);

			expect(requests[0]?.url).toBe(
				"https://proxy.example.com/v1beta/models/gemini-3-pro-image-preview:generateContent",
			);
			expect(requests[0]?.headers.Authorization).toBe("Bearer custom-proxy-token");
			expect(requests[0]?.headers["x-goog-api-key"]).toBeUndefined();
			expect(blockedJob.status).toBe("failed");
			expect(blockedJob.error?.code).toBe("content-rejected");
		});

		it("rejects separate mask inputs on google-gemini with invalid-request", async () => {
			const providerId = registerSingleModelProvider({
				id: "gem-mask",
				name: "Gemini Mask",
				protocol: "google-gemini",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
				model: "gemini-2.5-flash-image",
				supportsTextToImage: false,
				supportsImageToImage: true,
			});
			vi.spyOn(artifacts, "resolveInput").mockResolvedValue({ data: Buffer.from("bytes"), mimeType: "image/png" });

			const job = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "image-to-image",
					prompt: "edit",
					inputs: [
						{ kind: "image", source: { type: "workspace-file", path: "/tmp/ref.png" } },
						{ role: "mask", kind: "image", source: { type: "workspace-file", path: "/tmp/mask.png" } },
					],
				},
				signal,
			);

			expect(job.status).toBe("failed");
			expect(job.error?.code).toBe("invalid-request");
			expect(requests).toHaveLength(0);
		});
	});

	describe("openai-responses protocol", () => {
		it("posts to /responses with image_generation tool, input_image references, and extracts image_generation_call.result", async () => {
			nextResponse = () =>
				jsonResponse({
					id: "resp_1",
					status: "completed",
					output: [
						{ type: "reasoning", summary: [] },
						{ type: "image_generation_call", id: "ig_1", status: "completed", result: PNG_BASE64 },
					],
				});

			const providerId = registerSingleModelProvider({
				id: "resp-1",
				name: "OpenAI Responses Image",
				protocol: "openai-responses",
				baseUrl: "https://api.openai.com/v1",
				model: "gpt-4.1",
				supportsTextToImage: true,
				supportsImageToImage: true,
			});
			vi.spyOn(artifacts, "resolveInput").mockResolvedValue({ data: Buffer.from("ref-png"), mimeType: "image/png" });

			const job = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "image-to-image",
					prompt: "restyle as neon poster",
					dimensions: { width: 1024, height: 1536 },
					quality: "high",
					background: "opaque",
					outputFormat: "webp",
					inputFidelity: "high",
					inputs: [{ kind: "image", source: { type: "workspace-file", path: "/tmp/ref.png" } }],
				},
				signal,
			);

			expect(job.status).toBe("succeeded");
			expect(job.artifacts[0]).toMatchObject({ kind: "image", mimeType: "image/webp", width: 1024, height: 1536 });
			expect(requests[0]?.url).toBe("https://api.openai.com/v1/responses");
			expect(requests[0]?.headers).toEqual({
				"Content-Type": "application/json",
				Authorization: `Bearer ${API_KEY}`,
			});
			expect(JSON.parse(String(requests[0]?.body))).toEqual({
				model: "gpt-4.1",
				input: [
					{
						role: "user",
						content: [
							{
								type: "input_image",
								image_url: `data:image/png;base64,${Buffer.from("ref-png").toString("base64")}`,
							},
							{ type: "input_text", text: "restyle as neon poster" },
						],
					},
				],
				tools: [
					{
						type: "image_generation",
						size: "1024x1536",
						quality: "high",
						background: "opaque",
						output_format: "webp",
						input_fidelity: "high",
					},
				],
				tool_choice: { type: "image_generation" },
				store: false,
			});
		});

		it("rejects separate mask inputs and maps safety failures to content-rejected", async () => {
			nextResponse = () =>
				jsonResponse({
					status: "failed",
					error: { code: "content_policy_violation", message: `Blocked by safety policy (${API_KEY})` },
				});

			const providerId = registerSingleModelProvider({
				id: "resp-err",
				name: "Responses Err",
				protocol: "openai-responses",
				baseUrl: "https://api.openai.com/v1",
				model: "gpt-4.1",
				supportsTextToImage: true,
				supportsImageToImage: true,
			});
			vi.spyOn(artifacts, "resolveInput").mockResolvedValue({ data: Buffer.from("img"), mimeType: "image/png" });

			const maskJob = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "image-to-image",
					prompt: "edit",
					inputs: [
						{ kind: "image", source: { type: "workspace-file", path: "/tmp/ref.png" } },
						{ role: "mask", kind: "image", source: { type: "workspace-file", path: "/tmp/mask.png" } },
					],
				},
				signal,
			);
			expect(maskJob.status).toBe("failed");
			expect(maskJob.error?.code).toBe("invalid-request");

			const policyJob = await registry.submit(
				{
					ownerId,
					providerId,
					operation: "generate",
					kind: "image",
					mode: "text-to-image",
					prompt: "unsafe",
					inputs: [],
				},
				signal,
			);
			expect(policyJob.status).toBe("failed");
			expect(policyJob.error?.code).toBe("content-rejected");
			expect(policyJob.error?.message).toContain("***");
			expect(JSON.stringify(policyJob)).not.toContain(API_KEY);
		});
	});
});
