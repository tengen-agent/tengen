import type {
	MediaDimensions,
	MediaFailure,
	MediaGenerationMode,
	MediaImageBackground,
	MediaImageInputFidelity,
	MediaImageOutputFormat,
	MediaImageQuality,
} from "@tengen-agent/capability-sdk";

export const IMAGE_GENERATION_PROTOCOLS = ["openai-images", "google-gemini", "openai-responses"] as const;

export type ImageGenerationProtocol = (typeof IMAGE_GENERATION_PROTOCOLS)[number];

export const DEFAULT_IMAGE_GENERATION_PROTOCOL: ImageGenerationProtocol = "openai-images";

export function isImageGenerationProtocol(value: unknown): value is ImageGenerationProtocol {
	return typeof value === "string" && (IMAGE_GENERATION_PROTOCOLS as readonly string[]).includes(value);
}

export type CustomImageFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ResolvedImageAsset {
	readonly data: Buffer;
	readonly mimeType: string;
}

export interface ImageProtocolGenerateContext {
	readonly baseUrl: string;
	readonly model: string;
	readonly mode: Extract<MediaGenerationMode, "text-to-image" | "image-to-image">;
	readonly prompt: string;
	readonly references: readonly ResolvedImageAsset[];
	readonly mask?: ResolvedImageAsset;
	readonly dimensions?: MediaDimensions;
	readonly aspectRatio?: string;
	readonly resolution?: string;
	readonly quality?: MediaImageQuality;
	readonly background?: MediaImageBackground;
	readonly outputFormat?: MediaImageOutputFormat;
	readonly inputFidelity?: MediaImageInputFidelity;
	readonly apiKey?: string;
	readonly headers?: Record<string, string>;
	readonly fetchImpl: CustomImageFetch;
	readonly signal: AbortSignal;
}

export type ImageProtocolGenerateOutcome =
	| {
			readonly ok: true;
			readonly base64: string;
			readonly mimeType: string;
			readonly width?: number;
			readonly height?: number;
	  }
	| {
			readonly ok: false;
			readonly error: MediaFailure;
	  };

export interface ImageProtocolAdapter {
	readonly protocol: ImageGenerationProtocol;
	generate(ctx: ImageProtocolGenerateContext): Promise<ImageProtocolGenerateOutcome>;
}
