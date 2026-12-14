import type { MediaImageQuality } from "@tengen-agent/capability-sdk";
import type {
	ImageProtocolAdapter,
	ImageProtocolGenerateContext,
	ImageProtocolGenerateOutcome,
} from "../image-protocol-types.js";
import {
	buildRequestHeaders,
	httpFailure,
	REQUEST_TIMEOUT_MS,
	readUpstreamMessage,
	resolveGeminiAspectRatio,
	sniffMime,
	trimBaseUrl,
} from "../image-provider-http.js";

interface GeminiInlineData {
	data?: unknown;
	mimeType?: unknown;
	mime_type?: unknown;
}

interface GeminiPart {
	inlineData?: GeminiInlineData;
	inline_data?: GeminiInlineData;
}

interface GeminiGenerateContentResponse {
	candidates?: Array<{
		finishReason?: unknown;
		content?: {
			parts?: GeminiPart[];
		};
	}>;
	promptFeedback?: {
		blockReason?: unknown;
	};
}

const SAFETY_FINISH_REASONS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "IMAGE_SAFETY", "RECITATION"]);

function buildGeminiGenerateContentUrl(baseUrl: string, model: string): string {
	const trimmed = trimBaseUrl(baseUrl);
	const normalizedModel = model.replace(/^models\//, "");
	const parsed = new URL(trimmed);
	const path = parsed.pathname.replace(/\/+$/, "");
	const hasVersionSegment = /\/v1(?:beta|alpha)?$/i.test(path);
	const prefix = hasVersionSegment ? trimmed : `${trimmed}/v1beta`;
	return `${prefix}/models/${encodeURIComponent(normalizedModel)}:generateContent`;
}

function resolveGeminiImageSize(
	resolution: string | undefined,
	quality: MediaImageQuality | undefined,
): string | undefined {
	if (resolution) {
		const upper = resolution.trim().toUpperCase();
		if (upper === "1K" || upper === "2K" || upper === "4K") return upper;
	}
	if (!quality || quality === "auto") return undefined;
	if (quality === "low") return "1K";
	if (quality === "xhigh" || quality === "max") return "4K";
	return "2K";
}

function extractInlineImage(payload: GeminiGenerateContentResponse): { base64: string; mimeType: string } | undefined {
	const parts = payload.candidates?.[0]?.content?.parts ?? [];
	for (const part of parts) {
		const inline = part.inlineData ?? part.inline_data;
		if (typeof inline?.data === "string" && inline.data.length > 0) {
			const rawMime = typeof inline.mimeType === "string" ? inline.mimeType : inline.mime_type;
			const mimeType =
				typeof rawMime === "string" && rawMime.startsWith("image/") ? rawMime : sniffMime(inline.data);
			return { base64: inline.data, mimeType };
		}
	}
	return undefined;
}

export const googleGeminiProtocolAdapter: ImageProtocolAdapter = {
	protocol: "google-gemini",

	async generate(ctx: ImageProtocolGenerateContext): Promise<ImageProtocolGenerateOutcome> {
		if (ctx.mask) {
			return {
				ok: false,
				error: {
					code: "invalid-request",
					message: "Google Gemini image generation does not support separate mask images",
					retryable: false,
				},
			};
		}
		if (ctx.mode === "image-to-image" && ctx.references.length === 0) {
			return {
				ok: false,
				error: {
					code: "invalid-request",
					message: "Image editing requires at least one reference image",
					retryable: false,
				},
			};
		}

		const url = buildGeminiGenerateContentUrl(ctx.baseUrl, ctx.model);
		const aspectRatio = resolveGeminiAspectRatio(ctx.aspectRatio, ctx.dimensions);
		const imageSize = resolveGeminiImageSize(ctx.resolution, ctx.quality);
		const imageConfig: Record<string, string> = {
			...(aspectRatio ? { aspectRatio } : {}),
			...(imageSize ? { imageSize } : {}),
		};

		const parts: Array<Record<string, unknown>> = [
			...ctx.references.map((ref) => ({
				inlineData: {
					mimeType: ref.mimeType,
					data: ref.data.toString("base64"),
				},
			})),
			{ text: ctx.prompt },
		];

		const requestBody: Record<string, unknown> = {
			contents: [{ role: "user", parts }],
			generationConfig: {
				responseModalities: ["IMAGE"],
				...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
			},
		};

		const requestSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
		const response = await ctx.fetchImpl(url, {
			method: "POST",
			headers: buildRequestHeaders(ctx.headers, ctx.apiKey, {
				contentType: "application/json",
				authMode: "x-goog-api-key",
			}),
			body: JSON.stringify(requestBody),
			signal: requestSignal,
		});

		if (!response.ok) {
			return {
				ok: false,
				error: httpFailure(response.status, await readUpstreamMessage(response, ctx.apiKey)),
			};
		}

		const payload = (await response.json()) as GeminiGenerateContentResponse;
		const blockReason = payload.promptFeedback?.blockReason;
		if (typeof blockReason === "string" && blockReason.length > 0) {
			return {
				ok: false,
				error: {
					code: "content-rejected",
					message: `Gemini blocked the prompt: ${blockReason}`,
					retryable: false,
				},
			};
		}

		const extracted = extractInlineImage(payload);
		if (!extracted) {
			const finishReason = payload.candidates?.[0]?.finishReason;
			if (typeof finishReason === "string" && SAFETY_FINISH_REASONS.has(finishReason)) {
				return {
					ok: false,
					error: {
						code: "content-rejected",
						message: `Gemini rejected image generation: ${finishReason}`,
						retryable: false,
					},
				};
			}
			return {
				ok: false,
				error: {
					code: "provider-failed",
					message: "Gemini response did not include image data",
					retryable: false,
				},
			};
		}

		return {
			ok: true,
			base64: extracted.base64,
			mimeType: extracted.mimeType,
			...(ctx.dimensions ? { width: ctx.dimensions.width, height: ctx.dimensions.height } : {}),
		};
	},
};
