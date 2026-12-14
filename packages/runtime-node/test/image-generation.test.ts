import {
	DEFAULT_IMAGE_GENERATION_PROTOCOL,
	getImageProtocolAdapter,
	type ImageProtocolGenerateContext,
	isImageGenerationProtocol,
} from "@tengen/runtime-node/image-generation";
import { describe, expect, it } from "vitest";

const context = {
	baseUrl: "https://images.example/v1/",
	model: "image-model",
	mode: "text-to-image",
	prompt: "A mountain lake",
	references: [],
	apiKey: "fixture-credential",
	signal: new AbortController().signal,
} satisfies Omit<ImageProtocolGenerateContext, "fetchImpl">;

const base64 = "iVBORw0KGgo=";

describe("Node 生图协议公共入口", () => {
	it.each([
		{
			protocol: "openai-images",
			path: "images/generations",
			payload: { data: [{ b64_json: base64 }] },
		},
		{
			protocol: "openai-responses",
			path: "responses",
			payload: { output: [{ type: "image_generation_call", result: base64 }] },
		},
		{
			protocol: "google-gemini",
			path: "models/image-model:generateContent",
			payload: { candidates: [{ content: { parts: [{ inlineData: { data: base64 } }] } }] },
		},
	])("$protocol 使用宿主网络并返回统一图片结果", async ({ protocol, path, payload }) => {
		if (!isImageGenerationProtocol(protocol)) throw new Error(`未识别的生图协议：${protocol}`);
		const outcome = await getImageProtocolAdapter(protocol).generate({
			...context,
			fetchImpl: async (url, init) => {
				expect(url).toBe(context.baseUrl + path);
				expect(init.method).toBe("POST");
				return Response.json(payload);
			},
		});
		expect(outcome).toEqual({ ok: true, base64, mimeType: "image/png" });
	});

	it("默认协议下载第三方图片时不转发凭据和自定义请求头", async () => {
		const imageUrl = "https://cdn.example/result.jpg";
		const outcome = await getImageProtocolAdapter(DEFAULT_IMAGE_GENERATION_PROTOCOL).generate({
			...context,
			headers: { "X-Project": "fixture" },
			fetchImpl: async (url, init) => {
				if (init.method === "POST") {
					expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${context.apiKey}`);
					return Response.json({ data: [{ url: imageUrl }] });
				}
				expect(url).toBe(imageUrl);
				expect(init.method).toBe("GET");
				expect([...new Headers(init.headers)]).toEqual([]);
				return new Response(Uint8Array.of(255, 216, 255), { headers: { "Content-Type": "image/jpeg" } });
			},
		});
		expect(outcome).toEqual({ ok: true, base64: "/9j/", mimeType: "image/jpeg" });
	});

	it("上游鉴权失败时隐藏回显的密钥并标记不可重试", async () => {
		const outcome = await getImageProtocolAdapter("openai-responses").generate({
			...context,
			fetchImpl: async () => Response.json({ error: { message: `Invalid ${context.apiKey}` } }, { status: 401 }),
		});
		expect(outcome).toEqual({
			ok: false,
			error: { code: "unauthenticated", message: "HTTP 401: Invalid ***", retryable: false },
		});
	});

	it("宿主取消进行中的请求时保留取消原因", async () => {
		const controller = new AbortController();
		const reason = new Error("取消生图");
		const request = getImageProtocolAdapter("google-gemini").generate({
			...context,
			signal: controller.signal,
			fetchImpl: async (_, init) => {
				controller.abort(reason);
				init.signal?.throwIfAborted();
				return Response.json({});
			},
		});
		await expect(request).rejects.toBe(reason);
	});
});
