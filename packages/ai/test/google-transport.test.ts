import type { GoogleGenAIOptions } from "@google/genai";
import { describe, expect, it, vi } from "vitest";
import { streamSimpleGoogle } from "../src/providers/google/stream.js";
import { streamGoogleVertex } from "../src/providers/google-vertex/stream.js";
import { createProviderTestTransport, sseResponse } from "../src/testing/provider-test-transport.js";
import type { Context, Model } from "../src/types.js";

// 只替换 Vertex 的认证来源，避免 SDK 查找实际 ADC。请求构造、流式收发和解析均走安装的 SDK。
vi.mock(import("@google/genai"), async (importOriginal) => {
	const sdk = await importOriginal();
	return {
		...sdk,
		GoogleGenAI: class extends sdk.GoogleGenAI {
			constructor(options: GoogleGenAIOptions = {}) {
				if (!options.httpOptions?.fetch) throw new Error("SDK request without the injected transport");
				super(
					options.vertexai ? { ...options, project: undefined, location: undefined, apiKey: "test-key" } : options,
				);
			}
		},
	};
});

const context: Context = { messages: [{ role: "user", content: "Hello", timestamp: 1 }] };
const model: Model<"google-generative-ai"> = {
	api: "google-generative-ai",
	provider: "google",
	id: "gemini-2.5-pro",
	name: "Gemini",
	baseUrl: "https://provider.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

describe("Google SDK transport", () => {
	it.each(["google-generative-ai", "google-vertex"] as const)("streams %s over the supplied fetch", async (api) => {
		const transport = createProviderTestTransport([
			sseResponse([
				{ data: { candidates: [{ content: { role: "model", parts: [{ text: "reply" }] } }] } },
				{ data: { candidates: [{ finishReason: "STOP" }], usageMetadata: { totalTokenCount: 8 } } },
			]),
		]);
		const options = { fetch: transport.fetch, headers: { "X-Test-Route": api } };
		const stream =
			api === "google-vertex"
				? streamGoogleVertex({ ...model, api, provider: api }, context, {
						...options,
						project: "test",
						location: "global",
					})
				: streamSimpleGoogle(model, context, { ...options, apiKey: "test-key" });
		const result = await stream.result();
		expect(result.errorMessage).toBeUndefined();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([{ type: "text", text: "reply" }]);
		expect(transport.requests).toHaveLength(1);
		const [request] = transport.requests;
		expect(request.url).toContain(":streamGenerateContent");
		expect(request.headers.get("x-test-route")).toBe(api);
		expect(JSON.parse(request.body ?? "{}").contents).toMatchObject([{ role: "user", parts: [{ text: "Hello" }] }]);
	});
});
