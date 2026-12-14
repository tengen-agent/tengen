import type {
	ImageProtocolAdapter,
	ImageProtocolGenerateContext,
	ImageProtocolGenerateOutcome,
	ResolvedImageAsset,
} from "../image-protocol-types.js";
import { downloadImage, extensionForMime, resolveImageSize, sniffMime, trimBaseUrl } from "../image-provider-http.js";
import { requestOpenAiImage } from "./openai-image-client.js";

function uploadFile(asset: ResolvedImageAsset, name: string): File {
	return new File([new Uint8Array(asset.data)], `${name}.${extensionForMime(asset.mimeType)}`, {
		type: asset.mimeType,
	});
}

export const openAiImagesProtocolAdapter: ImageProtocolAdapter = {
	protocol: "openai-images",

	async generate(ctx: ImageProtocolGenerateContext): Promise<ImageProtocolGenerateOutcome> {
		const baseUrl = trimBaseUrl(ctx.baseUrl);
		const size = resolveImageSize(ctx.dimensions, ctx.aspectRatio);
		if (ctx.mode === "image-to-image" && !ctx.references.length) {
			return {
				ok: false,
				error: {
					code: "invalid-request",
					message: "Image editing requires at least one reference image",
					retryable: false,
				},
			};
		}

		const params = {
			model: ctx.model,
			prompt: ctx.prompt,
			n: 1,
			size,
			quality: ctx.quality,
			background: ctx.background,
			output_format: ctx.outputFormat,
		};
		const result = await requestOpenAiImage(ctx, (client, signal) => {
			if (ctx.mode === "text-to-image") return client.images.generate(params, { signal });
			// SDK 将单文件编码为 image，多文件按原顺序编码为 image[]。
			const image =
				ctx.references.length === 1
					? uploadFile(ctx.references[0]!, "image")
					: ctx.references.map((ref, index) => uploadFile(ref, `image-${index + 1}`));
			return client.images.edit(
				{
					...params,
					image,
					mask: ctx.mask ? uploadFile(ctx.mask, "mask") : undefined,
					input_fidelity: ctx.inputFidelity,
				},
				{ signal },
			);
		});
		if (!result.ok) return result;
		const item = result.payload.data?.[0];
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
