import { describe, expect, it } from "vitest";
import { loadLocalModelConfig } from "../src/models/configuration/local-model-config.js";

describe("loadLocalModelConfig disabled providers", () => {
	it("跳过被用户停用的服务商,保留其余", () => {
		const serialized = JSON.stringify({
			providers: {
				on: { baseUrl: "http://a/v1", apiKey: "k", api: "openai-completions", models: [{ id: "m1" }] },
				off: {
					baseUrl: "http://b/v1",
					apiKey: "k",
					api: "openai-completions",
					disabled: true,
					models: [{ id: "m2" }],
				},
			},
		});
		const result = loadLocalModelConfig("models.json", { exists: () => true, read: () => serialized });
		expect(result.error).toBeUndefined();
		expect(result.models.map((m) => `${m.provider}/${m.id}`)).toEqual(["on/m1"]);
		expect(result.apiKeys.has("off")).toBe(false);
	});

	it("校验通过 imageGeneration 字段并跳过纯生图端点 openai-images 与 google-gemini-images", () => {
		const serialized = JSON.stringify({
			providers: {
				imagesOpenAi: {
					baseUrl: "https://images.example.com/v1",
					apiKey: "k1",
					api: "openai-images",
					models: [{ id: "gpt-image-1.5", imageGeneration: { textToImage: true, imageToImage: true } }],
				},
				imagesGemini: {
					baseUrl: "https://generativelanguage.googleapis.com/v1beta",
					apiKey: "k2",
					api: "google-gemini-images",
					models: [
						{ id: "gemini-2.5-flash-image", imageGeneration: { textToImage: true, protocol: "google-gemini" } },
					],
				},
				mixed: {
					baseUrl: "https://relay.example.com/v1",
					apiKey: "k3",
					api: "openai-completions",
					models: [
						{ id: "gpt-5" },
						{ id: "gpt-image-2", api: "openai-images", imageGeneration: { textToImage: true } },
						{ id: "gemini-chat-img", api: "google-generative-ai", imageGeneration: { textToImage: true } },
					],
				},
			},
		});
		const result = loadLocalModelConfig("models.json", { exists: () => true, read: () => serialized });
		expect(result.error).toBeUndefined();
		expect(result.models.map((m) => `${m.provider}/${m.id}`)).toEqual(["mixed/gpt-5", "mixed/gemini-chat-img"]);
		expect([...result.providerNames]).toEqual(["mixed"]);
	});
});
