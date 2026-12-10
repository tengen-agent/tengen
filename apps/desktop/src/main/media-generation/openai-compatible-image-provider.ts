import { randomUUID } from "node:crypto";
import type {
	MediaFailure,
	MediaGenerationMode,
	MediaGenerationModeCapability,
	MediaProviderJob,
} from "@tengen-agent/capability-sdk";
import { MEDIA_PROTOCOL_VERSION } from "@tengen-agent/capability-sdk";
import {
	type CustomImageFetch,
	DEFAULT_IMAGE_GENERATION_PROTOCOL,
	type ImageGenerationProtocol,
	type ImageProtocolAdapter,
	type ResolvedImageAsset,
} from "./image-protocol-types.js";
import { redact } from "./image-provider-http.js";
import type { MediaArtifactStore } from "./media-artifact-store.js";
import type { MediaHostProviderSubmitInput, MediaProviderRegistration } from "./media-provider-registry.js";
import { googleGeminiProtocolAdapter } from "./protocols/google-gemini-adapter.js";
import { openAiImagesProtocolAdapter } from "./protocols/openai-images-adapter.js";
import { openAiResponsesImageProtocolAdapter } from "./protocols/openai-responses-adapter.js";

/**
 * 用户自配的多协议图片服务工厂（ADR-0151 修订）。
 *
 * 支持 3 套主流协议：
 * - `openai-images`：`POST {baseUrl}/images/generations` 与 `POST {baseUrl}/images/edits`
 * - `google-gemini`：`POST {baseUrl}/models/{model}:generateContent`（`responseModalities: ["IMAGE"]`）
 * - `openai-responses`：`POST {baseUrl}/responses`（内置 `image_generation` 工具）
 *
 * API Key 只在发请求的这一刻从 `getApiKey` 取出，不进描述符、不进日志、不进错误信息。
 */

export const MAX_IMAGE_EDIT_REFERENCES = 16;

export type { CustomImageFetch, ImageGenerationProtocol } from "./image-protocol-types.js";

export interface OpenAiCompatibleImageModelConfig {
	readonly id: string;
	/** 上游实际模型名；缺省回退 id。 */
	readonly upstreamModelId?: string;
	readonly displayName: string;
	readonly protocol?: ImageGenerationProtocol;
	readonly supportsTextToImage: boolean;
	readonly supportsImageToImage: boolean;
}

export interface OpenAiCompatibleMultiModelProviderConfig {
	readonly providerId: string;
	readonly displayName: string;
	readonly protocol?: ImageGenerationProtocol;
	readonly baseUrl: string;
	readonly headers?: Record<string, string>;
	readonly models: readonly OpenAiCompatibleImageModelConfig[];
	readonly requireApiKey: boolean;
	readonly missingApiKeyMessage?: string;
}

type GenerateInput = Extract<MediaHostProviderSubmitInput, { readonly operation: "generate" }>;

const PROTOCOL_ADAPTERS: Readonly<Record<ImageGenerationProtocol, ImageProtocolAdapter>> = {
	"openai-images": openAiImagesProtocolAdapter,
	"google-gemini": googleGeminiProtocolAdapter,
	"openai-responses": openAiResponsesImageProtocolAdapter,
};

function failedJob(error: MediaFailure): MediaProviderJob {
	return { id: randomUUID(), status: "failed", error };
}

function resolveModelBinding(
	config: OpenAiCompatibleMultiModelProviderConfig,
	requestedModelId?: string,
): { readonly upstreamModel: string; readonly protocol: ImageGenerationProtocol } {
	const matched = requestedModelId ? config.models.find((item) => item.id === requestedModelId) : config.models[0];
	const upstreamModel = matched
		? (matched.upstreamModelId ?? matched.id)
		: (requestedModelId ?? config.models[0]?.id ?? "");
	const protocol = matched?.protocol ?? config.protocol ?? DEFAULT_IMAGE_GENERATION_PROTOCOL;
	return { upstreamModel, protocol };
}

function buildModeCapabilities(modes: readonly MediaGenerationMode[]): MediaGenerationModeCapability[] {
	const result: MediaGenerationModeCapability[] = [];
	if (modes.includes("text-to-image")) {
		result.push({ mode: "text-to-image", inputs: [] });
	}
	if (modes.includes("image-to-image")) {
		result.push({
			mode: "image-to-image",
			inputs: [
				{ role: "reference", kinds: ["image"], minItems: 1, maxItems: MAX_IMAGE_EDIT_REFERENCES },
				{ role: "mask", kinds: ["image"], minItems: 0, maxItems: 1 },
			],
			minTotalItems: 1,
			maxTotalItems: MAX_IMAGE_EDIT_REFERENCES + 1,
		});
	}
	return result;
}

async function resolveGenerateInputs(
	artifacts: MediaArtifactStore,
	input: GenerateInput,
): Promise<
	{ readonly references: ResolvedImageAsset[]; readonly mask?: ResolvedImageAsset } | { readonly error: MediaFailure }
> {
	if (input.mode === "text-to-image") {
		if (input.inputs.length !== 0) {
			return {
				error: {
					code: "invalid-request",
					message: "Text-to-image does not accept references",
					retryable: false,
				},
			};
		}
		return { references: [] };
	}

	if (input.mode !== "image-to-image") {
		return {
			error: {
				code: "operation-unsupported",
				message: `Unsupported image generation mode: ${input.mode}`,
				retryable: false,
			},
		};
	}

	const referenceInputs = [];
	const maskInputs = [];
	for (const candidate of input.inputs) {
		if (candidate.kind !== "image") {
			return {
				error: {
					code: "invalid-request",
					message: "Image editing only accepts image inputs",
					retryable: false,
				},
			};
		}
		if (candidate.role === "mask") maskInputs.push(candidate);
		else referenceInputs.push(candidate);
	}

	if (referenceInputs.length === 0) {
		return {
			error: {
				code: "invalid-request",
				message: "Image editing requires at least one reference image",
				retryable: false,
			},
		};
	}
	if (referenceInputs.length > MAX_IMAGE_EDIT_REFERENCES) {
		return {
			error: {
				code: "invalid-request",
				message: `Image editing supports at most ${MAX_IMAGE_EDIT_REFERENCES} reference images`,
				retryable: false,
			},
		};
	}
	if (maskInputs.length > 1) {
		return {
			error: {
				code: "invalid-request",
				message: "Image editing supports at most one mask image",
				retryable: false,
			},
		};
	}

	const references = await Promise.all(referenceInputs.map((item) => artifacts.resolveInput(item)));
	const mask = maskInputs[0] ? await artifacts.resolveInput(maskInputs[0]) : undefined;
	return { references, ...(mask ? { mask } : {}) };
}

async function runGenerate(
	artifacts: MediaArtifactStore,
	fetchImpl: CustomImageFetch,
	config: OpenAiCompatibleMultiModelProviderConfig,
	apiKey: string | undefined,
	ownerId: string,
	input: GenerateInput,
	signal: AbortSignal,
): Promise<MediaProviderJob> {
	if (input.mode !== "text-to-image" && input.mode !== "image-to-image") {
		return failedJob({
			code: "operation-unsupported",
			message: `${config.displayName} does not support ${input.mode}`,
			retryable: false,
		});
	}

	const resolvedInputs = await resolveGenerateInputs(artifacts, input);
	if ("error" in resolvedInputs) return failedJob(resolvedInputs.error);

	const { upstreamModel, protocol } = resolveModelBinding(config, input.modelId);
	const adapter = PROTOCOL_ADAPTERS[protocol];
	const outcome = await adapter.generate({
		baseUrl: config.baseUrl,
		model: upstreamModel,
		mode: input.mode,
		prompt: input.prompt,
		references: resolvedInputs.references,
		...(resolvedInputs.mask ? { mask: resolvedInputs.mask } : {}),
		...(input.dimensions ? { dimensions: input.dimensions } : {}),
		...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
		...(input.resolution ? { resolution: input.resolution } : {}),
		...(input.quality ? { quality: input.quality } : {}),
		...(input.background ? { background: input.background } : {}),
		...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
		...(input.inputFidelity ? { inputFidelity: input.inputFidelity } : {}),
		apiKey,
		headers: config.headers,
		fetchImpl,
		signal,
	});

	if (!outcome.ok) return failedJob(outcome.error);

	const artifact = await artifacts.putBase64(ownerId, outcome.base64, {
		kind: "image",
		mimeType: outcome.mimeType,
		...(outcome.width && outcome.height ? { width: outcome.width, height: outcome.height } : {}),
	});
	return { id: randomUUID(), status: "succeeded", progress: 1, artifacts: [artifact] };
}

export function createOpenAiCompatibleMultiModelImageProvider(
	artifacts: MediaArtifactStore,
	config: OpenAiCompatibleMultiModelProviderConfig,
	getApiKey: () => string | undefined,
	fetchImpl: CustomImageFetch,
): MediaProviderRegistration {
	const modelDescriptors = config.models
		.map((model) => {
			const modes: MediaGenerationMode[] = [
				...(model.supportsTextToImage ? (["text-to-image"] as const) : []),
				...(model.supportsImageToImage ? (["image-to-image"] as const) : []),
			];
			return {
				id: model.id,
				displayName: model.displayName,
				sourceDisplayName: config.displayName,
				modes,
			};
		})
		.filter((model) => model.modes.length > 0);

	const unionModes: MediaGenerationMode[] = [
		...(modelDescriptors.some((model) => model.modes.includes("text-to-image")) ? (["text-to-image"] as const) : []),
		...(modelDescriptors.some((model) => model.modes.includes("image-to-image"))
			? (["image-to-image"] as const)
			: []),
	];

	return {
		descriptor: {
			id: config.providerId,
			ownerId: "desktop-app",
			displayName: config.displayName,
			protocolVersion: MEDIA_PROTOCOL_VERSION,
			capabilities: [
				{
					operation: "generate",
					kind: "image",
					modes: unionModes,
					models: modelDescriptors,
					modeCapabilities: buildModeCapabilities(unionModes),
					...(modelDescriptors[0] ? { defaultModelId: modelDescriptors[0].id } : {}),
				},
			],
		},
		submit: async (input, context) => {
			if (input.operation !== "generate") {
				return failedJob({
					code: "operation-unsupported",
					message: `${config.displayName} does not support ${input.operation}`,
					retryable: false,
				});
			}
			const apiKey = getApiKey();
			if (config.requireApiKey && !apiKey) {
				return failedJob({
					code: "unauthenticated",
					message:
						config.missingApiKeyMessage ??
						`The API key for AI service "${config.displayName}" is not available. Check it in Settings → Models.`,
					retryable: false,
				});
			}
			try {
				return await runGenerate(artifacts, fetchImpl, config, apiKey, context.ownerId, input, context.signal);
			} catch (error) {
				if (context.signal.aborted) throw error;
				const message = error instanceof Error ? error.message : "Image request failed";
				const timedOut = error instanceof Error && error.name === "TimeoutError";
				return failedJob({
					code: timedOut ? "provider-timeout" : "provider-failed",
					message: redact(timedOut ? "Image request timed out" : message, apiKey),
					retryable: true,
				});
			}
		},
	};
}
