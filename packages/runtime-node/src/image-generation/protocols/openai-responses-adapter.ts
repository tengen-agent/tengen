import type { ResponseUserInputContent } from "openai/resources/responses/responses.js";
import type {
	ImageProtocolAdapter,
	ImageProtocolGenerateContext,
	ImageProtocolGenerateOutcome,
} from "../image-protocol-types.js";
import { mimeForOutputFormat, redact, resolveImageSize, sniffMime } from "../image-provider-http.js";
import { requestOpenAiImage } from "./openai-image-client.js";

function inputContent(ctx: ImageProtocolGenerateContext): ResponseUserInputContent[] {
	return [
		...ctx.references.map((ref) => ({
			type: "input_image" as const,
			image_url: `data:${ref.mimeType};base64,${ref.data.toString("base64")}`,
		})),
		{ type: "input_text", text: ctx.prompt },
	];
}

export const openAiResponsesImageProtocolAdapter: ImageProtocolAdapter = {
	protocol: "openai-responses",

	async generate(ctx: ImageProtocolGenerateContext): Promise<ImageProtocolGenerateOutcome> {
		if (ctx.mask) {
			return {
				ok: false,
				error: {
					code: "invalid-request",
					message: "OpenAI Responses image_generation tool does not support separate mask images",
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

		const size = resolveImageSize(ctx.dimensions, ctx.aspectRatio);
		const result = await requestOpenAiImage(ctx, (client, signal) =>
			client.responses.create(
				{
					model: ctx.model,
					input: [{ role: "user", content: inputContent(ctx) }],
					tools: [
						{
							type: "image_generation",
							size,
							quality: ctx.quality,
							background: ctx.background,
							output_format: ctx.outputFormat,
							input_fidelity: ctx.inputFidelity,
						},
					],
					tool_choice: { type: "image_generation" },
					store: false,
				},
				{ signal },
			),
		);
		if (!result.ok) return result;
		const { payload } = result;
		if (payload.status === "failed" || payload.error) {
			const rawMessage =
				typeof payload.error?.message === "string" ? payload.error.message : "Responses image generation failed";
			const message = redact(rawMessage, ctx.apiKey);
			const isPolicy = /content|policy|safety/i.test(message);
			return {
				ok: false,
				error: {
					code: isPolicy ? "content-rejected" : "provider-failed",
					message,
					retryable: false,
				},
			};
		}

		const imageCall = payload.output?.find(
			(item) => item.type === "image_generation_call" && typeof item.result === "string" && item.result.length > 0,
		);
		if (imageCall?.type !== "image_generation_call" || typeof imageCall.result !== "string") {
			return {
				ok: false,
				error: {
					code: "provider-failed",
					message: "Responses API did not return an image_generation_call result",
					retryable: false,
				},
			};
		}

		const base64 = imageCall.result;
		const mimeType = mimeForOutputFormat(ctx.outputFormat) ?? sniffMime(base64);
		const match = /^(\d+)x(\d+)$/.exec(size);
		return {
			ok: true,
			base64,
			mimeType,
			...(match && ctx.dimensions ? { width: Number(match[1]), height: Number(match[2]) } : {}),
		};
	},
};
