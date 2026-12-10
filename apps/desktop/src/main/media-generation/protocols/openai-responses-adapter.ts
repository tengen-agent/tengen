import type {
	ImageProtocolAdapter,
	ImageProtocolGenerateContext,
	ImageProtocolGenerateOutcome,
} from "../image-protocol-types.js";
import {
	buildRequestHeaders,
	httpFailure,
	mimeForOutputFormat,
	REQUEST_TIMEOUT_MS,
	readUpstreamMessage,
	redact,
	resolveImageSize,
	sniffMime,
	trimBaseUrl,
} from "../image-provider-http.js";

interface ResponsesOutputItem {
	type?: unknown;
	result?: unknown;
	status?: unknown;
}

interface ResponsesImagePayload {
	status?: unknown;
	error?: { code?: unknown; message?: unknown } | null;
	output?: ResponsesOutputItem[];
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

		const baseUrl = trimBaseUrl(ctx.baseUrl);
		const size = resolveImageSize(ctx.dimensions, ctx.aspectRatio);
		const content: Array<Record<string, unknown>> = [
			...ctx.references.map((ref) => ({
				type: "input_image",
				image_url: `data:${ref.mimeType};base64,${ref.data.toString("base64")}`,
			})),
			{ type: "input_text", text: ctx.prompt },
		];

		const imageTool: Record<string, unknown> = {
			type: "image_generation",
			size,
			...(ctx.quality ? { quality: ctx.quality } : {}),
			...(ctx.background ? { background: ctx.background } : {}),
			...(ctx.outputFormat ? { output_format: ctx.outputFormat } : {}),
			...(ctx.inputFidelity ? { input_fidelity: ctx.inputFidelity } : {}),
		};

		const requestBody: Record<string, unknown> = {
			model: ctx.model,
			input: [{ role: "user", content }],
			tools: [imageTool],
			tool_choice: { type: "image_generation" },
			store: false,
		};

		const requestSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
		const response = await ctx.fetchImpl(`${baseUrl}/responses`, {
			method: "POST",
			headers: buildRequestHeaders(ctx.headers, ctx.apiKey, { contentType: "application/json" }),
			body: JSON.stringify(requestBody),
			signal: requestSignal,
		});

		if (!response.ok) {
			return {
				ok: false,
				error: httpFailure(response.status, await readUpstreamMessage(response, ctx.apiKey)),
			};
		}

		const payload = (await response.json()) as ResponsesImagePayload;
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
		if (!imageCall || typeof imageCall.result !== "string") {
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
