import OpenAI from "openai";
import type { ImageProtocolGenerateContext, ImageProtocolGenerateOutcome } from "../image-protocol-types.js";
import { buildRequestHeaders, httpFailure, REQUEST_TIMEOUT_MS, redact, trimBaseUrl } from "../image-provider-http.js";

/** 端点可能匿名或有自定义鉴权；只转发宿主配置，不把 SDK 读取的环境凭据带给中转站。 */
function imageFetch(ctx: ImageProtocolGenerateContext): typeof fetch {
	const send: typeof fetch = async (input, init = {}) => {
		const url = input instanceof Request ? input.url : String(input);
		const headers = buildRequestHeaders(
			ctx.headers,
			ctx.apiKey,
			init.body instanceof FormData ? {} : { contentType: "application/json" },
		);
		const response = await ctx.fetchImpl(url, { ...init, headers });
		// 兼容未标注 JSON 类型的网关；仍由 SDK 解码正文，不复制图片数据。
		if (response.ok && response.body && !response.headers.get("content-type")?.includes("json")) {
			const responseHeaders = new Headers(response.headers);
			responseHeaders.set("content-type", "application/json");
			return new Response(response.body, { status: response.status, headers: responseHeaders });
		}
		return response;
	};
	// 提供与 FormData 匹配的构造函数，避免 SDK 为检查上传支持而调用宿主 fetch('data:,')。
	return Object.assign(send, { Response });
}

export async function requestOpenAiImage<T>(
	ctx: ImageProtocolGenerateContext,
	request: (client: OpenAI, signal: AbortSignal) => Promise<T>,
): Promise<{ ok: true; payload: T } | Extract<ImageProtocolGenerateOutcome, { ok: false }>> {
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
	signal.throwIfAborted();
	const baseURL = trimBaseUrl(ctx.baseUrl);
	if (!baseURL) throw new Error("Image service URL is required");
	const client = new OpenAI({
		baseURL,
		// SDK 初始化要求非空密钥；匿名端点在 imageFetch 中不会发出此占位值。
		apiKey: ctx.apiKey || "unused",
		adminAPIKey: null,
		webhookSecret: null,
		organization: null,
		project: null,
		logLevel: "off",
		maxRetries: 0,
		timeout: REQUEST_TIMEOUT_MS,
		fetch: imageFetch(ctx),
	});
	try {
		const payload = await request(client, signal);
		signal.throwIfAborted();
		return { ok: true, payload };
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof OpenAI.APIConnectionTimeoutError)
			throw new DOMException("Image request timed out", "TimeoutError");
		if (error instanceof OpenAI.APIConnectionError && error.cause instanceof Error) throw error.cause;
		if (!(error instanceof OpenAI.APIError) || error.status === undefined) throw error;
		// SDK 的 message 可能包含整页网关 HTML，只回显结构化错误中的明文提示。
		const detail: unknown = error.error;
		const message = detail && typeof detail === "object" && "message" in detail ? detail.message : detail;
		const text = `HTTP ${error.status}${typeof message === "string" && message ? `: ${message}` : ""}`;
		return { ok: false, error: httpFailure(error.status, redact(text, ctx.apiKey)) };
	}
}
