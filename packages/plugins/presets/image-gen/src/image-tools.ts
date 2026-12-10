import type {
	PluginContext,
	PluginImageRef,
	PluginMediaArtifact,
	PluginMediaGenerationMode,
	PluginMediaImageBackground,
	PluginMediaImageInputFidelity,
	PluginMediaImageOutputFormat,
	PluginMediaImageQuality,
	PluginMediaInput,
	PluginMediaProviderDescriptor,
	PluginStoredBlobRef,
} from "@tengen-agent/plugin-sdk";
import { PluginMediaError } from "@tengen-agent/plugin-sdk";
import type { ImageRepository } from "./image-repository";
import { EDIT_IMAGE_TOOL_DESCRIPTION, GENERATE_IMAGE_TOOL_DESCRIPTION } from "./tool-descriptions";

interface GenerateImageInput {
	description?: string;
	prompt: string;
	size?: string;
	aspectRatio?: string;
	quality?: PluginMediaImageQuality;
	background?: PluginMediaImageBackground;
	outputFormat?: PluginMediaImageOutputFormat;
}

interface EditImageInput extends GenerateImageInput {
	sourceImageId?: string;
	sourceImagePath?: string;
	sourceImageIds?: string[];
	sourceImagePaths?: string[];
	maskImagePath?: string;
	inputFidelity?: PluginMediaImageInputFidelity;
}

const MAX_EDIT_REFERENCE_IMAGES = 16;

const PREVIEW_CARD_TYPE = "image-gen:preview";
const IMAGE_REFS_OPEN = "<tengen-images>";
const IMAGE_REFS_CLOSE = "</tengen-images>";
const SCOPE_USE = ["im-claw", "conversation", "project", "cli"] as const;
const HISTORY_TAB_ID = "history";
const BUILTIN_TENGEN_PROVIDER_ID = "desktop-app:tengen";
const AUTO_PROVIDER_ID = "__auto__";

const sizeSchema = {
	type: "string",
	description:
		"Output dimensions as WIDTHxHEIGHT. Choose a size matching the requested aspect ratio; omit for default.",
};

const aspectRatioSchema = {
	type: "string",
	description: "Preferred aspect ratio such as 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, or 2:3.",
};

const qualitySchema = {
	type: "string",
	enum: ["auto", "low", "medium", "high", "xhigh", "max"],
	description: "Rendering quality tier when the user asks for higher/lower quality or fast draft output.",
};

const backgroundSchema = {
	type: "string",
	enum: ["auto", "transparent", "opaque"],
	description: "Use transparent when the user requests a transparent-background PNG/WebP asset.",
};

const outputFormatSchema = {
	type: "string",
	enum: ["png", "webp", "jpeg"],
	description: "Requested output image format.",
};

const inputFidelitySchema = {
	type: "string",
	enum: ["low", "high"],
	description: "Use high when editing requires preserving fine details such as faces, logos, or typography.",
};

const generateParameters = {
	type: "object",
	properties: {
		description: { type: "string", description: "Short description of this tool call." },
		prompt: {
			type: "string",
			description:
				"Detailed English image prompt including subject, style, lighting, and composition.",
		},
		size: sizeSchema,
		aspectRatio: aspectRatioSchema,
		quality: qualitySchema,
		background: backgroundSchema,
		outputFormat: outputFormatSchema,
	},
	required: ["prompt"],
	additionalProperties: false,
};

const editParameters = {
	type: "object",
	properties: {
		description: { type: "string", description: "Short description of this tool call." },
		prompt: {
			type: "string",
			description: "Clear English instruction describing only the requested source-image changes.",
		},
		sourceImageId: {
			type: "string",
			description:
				`Generated image id from the latest ${IMAGE_REFS_OPEN} marker or the attached edit target.`,
		},
		sourceImagePath: {
			type: "string",
			description:
				"Absolute local image path. Use this instead of sourceImageId for uploaded or attached files.",
		},
		sourceImageIds: {
			type: "array",
			items: { type: "string" },
			description:
				"Multiple generated image ids for multi-image reference blending or consistency edits (up to 16 total).",
		},
		sourceImagePaths: {
			type: "array",
			items: { type: "string" },
			description:
				"Multiple absolute local image paths for multi-image reference editing (up to 16 total).",
		},
		maskImagePath: {
			type: "string",
			description:
				"Optional absolute local path to a PNG mask image for inpainting (supported by OpenAI Images endpoints).",
		},
		size: sizeSchema,
		aspectRatio: aspectRatioSchema,
		quality: qualitySchema,
		background: backgroundSchema,
		outputFormat: outputFormatSchema,
		inputFidelity: inputFidelitySchema,
	},
	required: ["prompt"],
	additionalProperties: false,
};

function cards(images: PluginImageRef[]): unknown[] {
	if (images.length === 0) return [];
	return [
		{
			type: PREVIEW_CARD_TYPE,
			key: images[0]?.rootId,
			payload: { images },
		},
	];
}

function result(kind: "generated" | "edited", images: PluginImageRef[]): Record<string, unknown> {
	const marker =
		images.length > 0
			? `${IMAGE_REFS_OPEN}${JSON.stringify(images)}${IMAGE_REFS_CLOSE}`
			: "";
	return {
		ok: images.length > 0,
		summary:
			kind === "generated"
				? `Generated ${images.length} image(s). ${marker}`
				: `Edited ${images.length} image(s). ${marker}`,
		images,
		cards: cards(images),
	};
}

/**
 * 把网关的业务失败翻译成给模型看的结论。
 *
 * 这些不是异常而是常规业务分支：额度用尽、档位不含图像生成、服务端未配置模型，
 * 抛错只会让模型反复重试。`retryable: false` 明确告诉它换一条路（改成文字描述、
 * 或提示用户去升级订阅），而不是再打一次必然失败的请求。
 */
function mediaFailure(error: PluginMediaError): Record<string, unknown> {
	const message = ((): string => {
		switch (error.code) {
			case "quota-exhausted":
				return "The user's Tengen subscription quota is used up, so no image can be produced right now. Tell the user their image quota is exhausted and when it resets, and do not retry.";
			case "not-entitled":
				return "The user's current Tengen plan does not include image generation. Tell the user to upgrade their subscription, and do not retry.";
			case "provider-unavailable":
			case "operation-unsupported":
				return "No installed media provider can perform this image operation. Tell the user that image generation is unavailable, and do not retry.";
			default:
				return `Image generation failed: ${error.message}`;
		}
	})();
	return { ok: false, retryable: false, error: message };
}

function dimensionsFromSize(size: string | undefined): { width: number; height: number } | undefined {
	const match = /^(\d+)x(\d+)$/.exec(size?.trim() ?? "");
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function supportsMode(provider: PluginMediaProviderDescriptor, mode: PluginMediaGenerationMode): boolean {
	return provider.capabilities.some(
		(capability) =>
			capability.operation === "generate" &&
			capability.kind === "image" &&
			capability.modes.includes(mode),
	);
}

export function selectImageProvider(
	providers: readonly PluginMediaProviderDescriptor[],
	mode: PluginMediaGenerationMode,
	preferredProviderId?: string,
): PluginMediaProviderDescriptor {
	const candidates = providers.filter((provider) => supportsMode(provider, mode));
	if (preferredProviderId && preferredProviderId !== AUTO_PROVIDER_ID) {
		const preferred = candidates.find((provider) => provider.id === preferredProviderId);
		if (preferred) return preferred;
		throw new PluginMediaError({
			code: "provider-unavailable",
			message: `The selected image provider is unavailable or does not support ${mode}: ${preferredProviderId}`,
			retryable: false,
		});
	}
	const provider = candidates.find((candidate) => candidate.id === BUILTIN_TENGEN_PROVIDER_ID) ?? candidates[0];
	if (!provider) {
		throw new PluginMediaError({
			code: "provider-unavailable",
			message: `No media provider supports ${mode}`,
			retryable: false,
		});
	}
	return provider;
}

export function selectImageModel(
	provider: PluginMediaProviderDescriptor,
	mode: PluginMediaGenerationMode,
	preferredModelId?: string,
): string | undefined {
	const capabilities = provider.capabilities.filter(
		(capability): capability is Extract<(typeof provider.capabilities)[number], { operation: "generate" }> =>
			capability.operation === "generate" && capability.kind === "image" && capability.modes.includes(mode),
	);
	if (preferredModelId) {
		const available = capabilities.some(
			(capability) =>
				!capability.models ||
				capability.models.some((model) => model.id === preferredModelId && model.modes.includes(mode)),
		);
		if (!available) {
			throw new PluginMediaError({
				code: "provider-unavailable",
				message: `The selected image model is unavailable or does not support ${mode}: ${preferredModelId}`,
				retryable: false,
			});
		}
		return preferredModelId;
	}
	return capabilities
		.map((capability) => {
			const preferred = capability.models?.find(
				(model) => model.id === capability.defaultModelId && model.modes.includes(mode),
			);
			return preferred?.id ?? capability.models?.find((model) => model.modes.includes(mode))?.id;
		})
		.find((modelId): modelId is string => modelId !== undefined);
}

async function findProviderAndModel(
	ctx: PluginContext,
	mode: PluginMediaGenerationMode,
): Promise<{ providerId: string; modelId?: string }> {
	const providers = await ctx.media.listProviders();
	const settings = await ctx.official.agent.getImageGeneration();
	const preferredProviderId = mode === "text-to-image" ? settings.textToImageProviderId : settings.imageToImageProviderId;
	const preferredModelId = mode === "text-to-image" ? settings.textToImageModelId : settings.imageToImageModelId;
	const provider = selectImageProvider(providers, mode, preferredProviderId);
	return { providerId: provider.id, modelId: selectImageModel(provider, mode, preferredModelId) };
}

function requireImageArtifact(artifact: PluginMediaArtifact | undefined): PluginMediaArtifact {
	if (!artifact || artifact.kind !== "image") {
		throw new PluginMediaError({
			code: "provider-failed",
			message: "Media provider did not return an image artifact",
			retryable: false,
		});
	}
	return artifact;
}

interface MediaGenerateOptions {
	prompt: string;
	size?: string;
	aspectRatio?: string;
	quality?: PluginMediaImageQuality;
	background?: PluginMediaImageBackground;
	outputFormat?: PluginMediaImageOutputFormat;
	inputFidelity?: PluginMediaImageInputFidelity;
}

async function generateThroughMedia(
	ctx: PluginContext,
	input: MediaGenerateOptions,
	sources: readonly PluginMediaInput[] = [],
): Promise<{ blob: PluginStoredBlobRef; providerId: string }> {
	const mode = sources.length > 0 ? "image-to-image" : "text-to-image";
	const { providerId, modelId } = await findProviderAndModel(ctx, mode);
	const submitted = await ctx.media.submit({
		operation: "generate",
		providerId,
		kind: "image",
		mode,
		prompt: input.prompt,
		modelId,
		dimensions: dimensionsFromSize(input.size),
		...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
		...(input.quality ? { quality: input.quality } : {}),
		...(input.background ? { background: input.background } : {}),
		...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
		...(input.inputFidelity ? { inputFidelity: input.inputFidelity } : {}),
		inputs: [...sources],
	});
	const job = await ctx.jobs.wait(submitted, { pollIntervalMs: 1_000 });
	if (job.status === "failed" && job.error) throw new PluginMediaError(job.error);
	if (job.status === "cancelled") {
		throw new PluginMediaError({ code: "cancelled", message: "Image generation was cancelled", retryable: false });
	}
	const artifact = requireImageArtifact(job.artifacts[0]);
	try {
		const saved = await ctx.artifacts.persist(artifact, { type: "plugin-blob" });
		if (saved.type !== "plugin-blob") throw new Error("Generated image was not saved to plugin storage");
		return {
			blob: { id: saved.blobId, url: saved.url, mimeType: saved.mimeType },
			providerId,
		};
	} finally {
		await ctx.artifacts.release(artifact).catch(() => undefined);
	}
}

/**
 * 生成完跳到历史标签卡。带上触发会话：用户同时开着别的会话时，后台会话不会在用户
 * 眼前打开面板，宿主等用户切过去再打开（Plugin API 2.14.0）。
 */
function openHistoryTab(ctx: PluginContext, session: { readonly id: string; readonly cwd: string }): void {
	ctx.ui.openActivityTab(HISTORY_TAB_ID, { cwd: session.cwd, sessionId: session.id });
}

export function registerImageTools(ctx: PluginContext, repository: ImageRepository): void {
	ctx.agent.registerTool<GenerateImageInput>({
		id: "generate-image",
		name: "generate_image",
		label: "%tool.generate_image%",
		description: GENERATE_IMAGE_TOOL_DESCRIPTION,
		parameters: generateParameters,
		timeoutMs: 300_000,
		scope_use: SCOPE_USE,
		handler: async ({ session, trigger }) => {
			let generated: { blob: PluginStoredBlobRef; providerId: string };
			try {
				generated = await generateThroughMedia(ctx, trigger.input);
			} catch (error) {
				if (error instanceof PluginMediaError) return mediaFailure(error);
				throw error;
			}
			const image = await repository.persist(generated.blob, {
				providerId: generated.providerId,
				sessionId: session.id,
			});
			openHistoryTab(ctx, session);
			return result("generated", [image]);
		},
	});

	ctx.agent.registerTool<EditImageInput>({
		id: "edit-image",
		name: "edit_image",
		label: "%tool.edit_image%",
		description: EDIT_IMAGE_TOOL_DESCRIPTION,
		parameters: editParameters,
		timeoutMs: 300_000,
		scope_use: SCOPE_USE,
		handler: async ({ session, trigger }) => {
			const input = trigger.input;
			const hasMultiArrays = Boolean(input.sourceImageIds?.length || input.sourceImagePaths?.length);
			if (!hasMultiArrays && input.sourceImageId && input.sourceImagePath) {
				return {
					ok: false,
					retryable: true,
					error: "Provide exactly one image source.",
				};
			}

			const imageIds = [
				...(input.sourceImageId ? [input.sourceImageId] : []),
				...(input.sourceImageIds ?? []),
			].filter((value) => value.trim().length > 0);
			const imagePaths = [
				...(input.sourceImagePath ? [input.sourceImagePath] : []),
				...(input.sourceImagePaths ?? []),
			].filter((value) => value.trim().length > 0);

			if (imageIds.length === 0 && imagePaths.length === 0) {
				return {
					ok: false,
					retryable: true,
					error: "Provide sourceImageId, sourceImagePath, sourceImageIds, or sourceImagePaths.",
				};
			}
			if (imageIds.length + imagePaths.length > MAX_EDIT_REFERENCE_IMAGES) {
				return {
					ok: false,
					retryable: true,
					error: `At most ${MAX_EDIT_REFERENCE_IMAGES} reference images are supported.`,
				};
			}

			const sources: PluginMediaInput[] = [];
			for (const id of imageIds) {
				const generatedSource = await repository.read(id);
				if (!generatedSource) throw new Error(`Image source was not found: ${id}`);
				sources.push({
					kind: "image",
					mimeType: generatedSource.mimeType,
					source: { type: "plugin-blob", blobId: generatedSource.id },
				});
			}
			for (const path of imagePaths) {
				sources.push({
					kind: "image",
					source: { type: "workspace-file", path },
				});
			}
			if (input.maskImagePath?.trim()) {
				sources.push({
					role: "mask",
					kind: "image",
					source: { type: "workspace-file", path: input.maskImagePath.trim() },
				});
			}

			let generated: { blob: PluginStoredBlobRef; providerId: string };
			try {
				generated = await generateThroughMedia(
					ctx,
					{
						prompt: input.prompt,
						size: input.size,
						aspectRatio: input.aspectRatio,
						quality: input.quality,
						background: input.background,
						outputFormat: input.outputFormat,
						inputFidelity: input.inputFidelity,
					},
					sources,
				);
			} catch (error) {
				if (error instanceof PluginMediaError) return mediaFailure(error);
				throw error;
			}
			const primarySourceId = imageIds[0];
			const sourceLineage = primarySourceId ? await repository.lineage(primarySourceId) : [];
			const rootId = sourceLineage[0]?.rootId;
			const image = await repository.persist(generated.blob, {
				rootId,
				parent: primarySourceId,
				providerId: generated.providerId,
				sessionId: session.id,
			});
			openHistoryTab(ctx, session);
			return result("edited", [image]);
		},
	});
}
