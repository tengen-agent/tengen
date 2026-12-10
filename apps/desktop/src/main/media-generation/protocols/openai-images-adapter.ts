import type {
	ImageProtocolAdapter,
	ImageProtocolGenerateContext,
	ImageProtocolGenerateOutcome,
} from "../image-protocol-types.js";
import {
	buildRequestHeaders,
	downloadImage,
	extensionForMime,
	httpFailure,
	REQUEST_TIMEOUT_MS,
	readUpstreamMessage,
	resolveImageSize,
	sniffMime,
	trimBaseUrl,
} from "../image-provider-http.js";

interface ImagesResponseItem {
	b64_json?: unknown;
	url?: unknown;
}

export const openAiImagesProtocolAdapter: ImageProtocolAdapter = {
	protocol: "openai-images",

	async generate(ctx: ImageProtocolGenerateContext): Promise<ImageProtocolGenerateOutcome> {
		const baseUrl = trimBaseUrl(ctx.baseUrl);
		const size = resolveImageSize(ctx.dimensions, ctx.aspectRatio);
		const requestSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);

		let response: Response;
		if (ctx.mode === "image-to-image") {
			if (ctx.references.length === 0) {
				return {
					ok: false,
					error: {
						code: "invalid-request",
						message: "Image editing requires at least one reference image",
						retryable: false,
					},
				};
			}
			const form = new FormData();
			form.set("model", ctx.model);
			form.set("prompt", ctx.prompt);
			form.set("n", "1");
			form.set("size", size);
			if (ctx.quality) form.set("quality", ctx.quality);
			if (ctx.background) form.set("background", ctx.background);
			if (ctx.outputFormat) form.set("output_format", ctx.outputFormat);
			if (ctx.inputFidelity) form.set("input_fidelity", ctx.inputFidelity);

			// 单图沿用 `image` 字段确保兼容全部现有 OpenAI 兼容网关；多图按 OpenAI Images API 规范使用 `image[]`。
			if (ctx.references.length === 1) {
				const ref = ctx.references[0]!;
				form.set(
					"image",
					new Blob([new Uint8Array(ref.data)], { type: ref.mimeType }),
					`image.${extensionForMime(ref.mimeType)}`,
				);
			} else {
				for (const [index, ref] of ctx.references.entries()) {
					form.append(
						"image[]",
						new Blob([new Uint8Array(ref.data)], { type: ref.mimeType }),
						`image-${index + 1}.${extensionForMime(ref.mimeType)}`,
					);
				}
			}

			if (ctx.mask) {
				form.set(
					"mask",
					new Blob([new Uint8Array(ctx.mask.data)], { type: ctx.mask.mimeType }),
					`mask.${extensionForMime(ctx.mask.mimeType)}`,
				);
			}

			response = await ctx.fetchImpl(`${baseUrl}/images/edits`, {
				method: "POST",
				headers: buildRequestHeaders(ctx.headers, ctx.apiKey),
				body: form,
				signal: requestSignal,
			});
		} else {
			// 仅在调用方显式指定新版参数时附带，避免轻量化第三方 OpenAI 兼容网关拒绝未知字段。
			const body: Record<string, unknown> = {
				model: ctx.model,
				prompt: ctx.prompt,
				n: 1,
				size,
				...(ctx.quality ? { quality: ctx.quality } : {}),
				...(ctx.background ? { background: ctx.background } : {}),
				...(ctx.outputFormat ? { output_format: ctx.outputFormat } : {}),
			};
			response = await ctx.fetchImpl(`${baseUrl}/images/generations`, {
				method: "POST",
				headers: buildRequestHeaders(ctx.headers, ctx.apiKey, { contentType: "application/json" }),
				body: JSON.stringify(body),
				signal: requestSignal,
			});
		}

		if (!response.ok) {
			return {
				ok: false,
				error: httpFailure(response.status, await readUpstreamMessage(response, ctx.apiKey)),
			};
		}

		const payload = (await response.json()) as { data?: ImagesResponseItem[] };
		const item = payload.data?.[0];
		let base64: string | undefined;
		let mimeType: string | undefined;
		if (typeof item?.b64_json === "string" && item.b64_json.length > 0) {
			base64 = item.b64_json;
			mimeType = sniffMime(base64);
		} else if (typeof item?.url === "string" && item.url.length > 0) {
			({ base64, mimeType } = await downloadImage(
				ctx.fetchImpl,
				item.url,
				baseUrl,
				ctx.apiKey,
				ctx.headers,
				ctx.signal,
			));
		}

		if (!base64 || !mimeType) {
			return {
				ok: false,
				error: {
					code: "provider-failed",
					message: "The image service response did not include image data",
					retryable: false,
				},
			};
		}

		const match = /^(\d+)x(\d+)$/.exec(size);
		return {
			ok: true,
			base64,
			mimeType,
			...(match && ctx.dimensions ? { width: Number(match[1]), height: Number(match[2]) } : {}),
		};
	},
};
