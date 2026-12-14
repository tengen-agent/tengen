import {
	DEFAULT_IMAGE_GENERATION_PROTOCOL,
	getImageProtocolAdapter,
	type ImageProtocolGenerateContext,
	isImageGenerationProtocol,
} from "@tengen/runtime-node/image-generation";
import { afterEach, describe, expect, it, vi } from "vitest";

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
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each(["openai-images", "openai-responses"] as const)(
		"%s 只发送端点凭据，不继承 SDK 环境变量",
		async (protocol) => {
			vi.stubEnv("OPENAI_API_KEY", "fixture-env-key");
			vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Private: env-only");
			vi.stubEnv("OPENAI_ORG_ID", "fixture-org");
			const requests: Headers[] = [];
			const adapter = getImageProtocolAdapter(protocol);
			const fetchImpl = async (_url: string, init: RequestInit) => {
				requests.push(new Headers(init.headers));
				// 部分兼容网关将 JSON 返回为 text/plain。
				return new Response(
					JSON.stringify(
						protocol === "openai-images"
							? { data: [{ b64_json: base64 }] }
							: { output: [{ type: "image_generation_call", result: base64 }] },
					),
				);
			};
			expect(await adapter.generate({ ...context, apiKey: undefined, fetchImpl })).toMatchObject({
				ok: true,
				base64,
			});
			expect(await adapter.generate({ ...context, headers: { "X-Api-Key": "explicit" }, fetchImpl })).toMatchObject({
				ok: true,
				base64,
			});
			expect(requests).toHaveLength(2);
			for (const headers of requests) {
				expect(headers.has("authorization")).toBe(false);
				expect(headers.has("openai-organization")).toBe(false);
				expect(headers.has("x-private")).toBe(false);
			}
			expect(requests[1]?.get("x-api-key")).toBe("explicit");
		},
	);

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

	it.each([
		[400, JSON.stringify({ error: "safety policy" }), "content-rejected", "HTTP 400: safety policy", false],
		[429, JSON.stringify({ message: "slow down" }), "provider-failed", "HTTP 429: slow down", true],
		[503, "<html>gateway</html>", "provider-failed", "HTTP 503", true],
	] as const)("生图失败不重复提交，保留 HTTP %i 的分类", async (status, body, code, message, retryable) => {
		const requests: string[] = [];
		const outcome = await getImageProtocolAdapter("openai-images").generate({
			...context,
			fetchImpl: async (url) => {
				requests.push(url);
				return new Response(body, { status });
			},
		});
		expect(outcome).toEqual({ ok: false, error: { code, message, retryable } });
		expect(requests).toEqual([`${context.baseUrl}images/generations`]);
	});

	it("单图编辑保留 image 字段与文件类型，且不向宿主发起 SDK 探测请求", async () => {
		const requests: string[] = [];
		const outcome = await getImageProtocolAdapter("openai-images").generate({
			...context,
			mode: "image-to-image",
			references: [{ data: Buffer.from("jpg"), mimeType: "image/jpeg" }],
			fetchImpl: async (url, init) => {
				requests.push(url);
				expect(init.body).toBeInstanceOf(FormData);
				const form = init.body as FormData;
				expect(form.get("image")).toMatchObject({ name: "image.jpg", type: "image/jpeg" });
				expect(form.has("image[]")).toBe(false);
				expect(new Headers(init.headers).has("content-type")).toBe(false);
				return Response.json({ data: [{ b64_json: base64 }] });
			},
		});
		expect(outcome).toMatchObject({ ok: true, base64 });
		expect(requests).toEqual([`${context.baseUrl}images/edits`]);
	});

	it("连接失败和超时只发送一次，分别保留宿主错误与 TimeoutError 类型", async () => {
		const disconnected = new TypeError("connection closed");
		const requests: string[] = [];
		const fetchImpl = async (url: string) => {
			requests.push(url);
			if (requests.length === 1) throw disconnected;
			throw new DOMException("operation timed out", "TimeoutError");
		};
		const adapter = getImageProtocolAdapter("openai-responses");
		await expect(adapter.generate({ ...context, fetchImpl })).rejects.toBe(disconnected);
		await expect(adapter.generate({ ...context, fetchImpl })).rejects.toMatchObject({ name: "TimeoutError" });
		expect(requests).toEqual([`${context.baseUrl}responses`, `${context.baseUrl}responses`]);
	});

	it("已取消的请求不产生网络调用", async () => {
		const requests: string[] = [];
		const signal = AbortSignal.abort(new Error("任务已取消"));
		const request = getImageProtocolAdapter("openai-images").generate({
			...context,
			signal,
			fetchImpl: async (url) => {
				requests.push(url);
				return Response.json({ data: [{ b64_json: base64 }] });
			},
		});
		await expect(request).rejects.toBe(signal.reason);
		expect(requests).toEqual([]);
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

	it.each(["openai-images", "openai-responses", "google-gemini"] as const)(
		"%s 宿主取消进行中的请求时保留取消原因",
		async (protocol) => {
			const controller = new AbortController();
			const reason = new Error("取消生图");
			const request = getImageProtocolAdapter(protocol).generate({
				...context,
				signal: controller.signal,
				fetchImpl: async (_, init) => {
					controller.abort(reason);
					init.signal?.throwIfAborted();
					return Response.json({});
				},
			});
			await expect(request).rejects.toBe(reason);
		},
	);
});
