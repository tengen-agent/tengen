import { describe, expect, it } from "vitest";
import {
	defaultEndpointVersionSegment,
	isApiVersionPathSegment,
	resolveEndpointBaseUrl,
	supportsAutoVersionPath,
} from "../src/protocol/index.js";

describe("resolveEndpointBaseUrl", () => {
	it.each([
		["https://gw.example.com", "https://gw.example.com/v1"],
		["https://gw.example.com/", "https://gw.example.com/v1"],
		["https://gw.example.com/openai", "https://gw.example.com/openai/v1"],
		["https://gw.example.com/openai/", "https://gw.example.com/openai/v1"],
		["http://localhost:11434", "http://localhost:11434/v1"],
		["https://gw.example.com?tenant=a", "https://gw.example.com/v1?tenant=a"],
		["https://gw.example.com/v1", "https://gw.example.com/v1"],
		["https://gw.example.com/v1/", "https://gw.example.com/v1/"],
		["https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4"],
		["https://ark.example.com/api/v3", "https://ark.example.com/api/v3"],
		["https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1"],
		[
			"https://generativelanguage.googleapis.com/v1beta/openai",
			"https://generativelanguage.googleapis.com/v1beta/openai",
		],
		["https://gw.example.com/V2", "https://gw.example.com/V2"],
	])("OpenAI 系开启自适应：%s → %s", (baseUrl, expected) => {
		for (const api of ["openai-completions", "openai-responses", "openai-completions-deepseek"]) {
			expect(resolveEndpointBaseUrl(api, baseUrl, true)).toBe(expected);
		}
	});

	it.each([
		["https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1beta"],
		["https://gw.example.com/gemini/", "https://gw.example.com/gemini/v1beta"],
		["https://gw.example.com/v1beta", "https://gw.example.com/v1beta"],
		["https://gw.example.com/v1", "https://gw.example.com/v1"],
		["https://gw.example.com/v1alpha", "https://gw.example.com/v1alpha"],
	])("Gemini 原生开启自适应：%s → %s", (baseUrl, expected) => {
		expect(resolveEndpointBaseUrl("google-generative-ai", baseUrl, true)).toBe(expected);
	});

	it("缺省视为开启", () => {
		expect(resolveEndpointBaseUrl("openai-completions", "https://gw.example.com")).toBe("https://gw.example.com/v1");
	});

	it.each([
		["openai-completions", "https://gw.example.com"],
		["openai-responses", "https://gw.example.com/"],
		["google-generative-ai", "https://gw.example.com/gemini"],
	])("关闭时 %s 原样使用 %s", (api, baseUrl) => {
		expect(resolveEndpointBaseUrl(api, baseUrl, false)).toBe(baseUrl);
	});

	it.each([
		"anthropic-messages",
		"azure-openai-responses",
		"bedrock-converse-stream",
		"google-vertex",
		"google-gemini-cli",
		"openai-images",
		undefined,
	])("不参与自适应的协议 %s 原样返回", (api) => {
		expect(resolveEndpointBaseUrl(api, "https://gw.example.com", true)).toBe("https://gw.example.com");
		expect(supportsAutoVersionPath(api)).toBe(false);
		expect(defaultEndpointVersionSegment(api)).toBeUndefined();
	});

	it("无法解析的地址原样返回", () => {
		expect(resolveEndpointBaseUrl("openai-completions", "not a url", true)).toBe("not a url");
	});

	it("结果幂等", () => {
		const once = resolveEndpointBaseUrl("google-generative-ai", "https://gw.example.com", true);
		expect(resolveEndpointBaseUrl("google-generative-ai", once, true)).toBe(once);
	});

	it.each([
		["v1", true],
		["V4", true],
		["v1beta", true],
		["v1alpha2", true],
		["", false],
		["api", false],
		["v1.0", false],
		["version1", false],
	])("路径段 %j 是否为版本段：%s", (segment, expected) => {
		expect(isApiVersionPathSegment(segment)).toBe(expected);
	});

	it("按协议给出默认版本段", () => {
		expect(defaultEndpointVersionSegment("openai-responses")).toBe("v1");
		expect(defaultEndpointVersionSegment("google-generative-ai")).toBe("v1beta");
		expect(supportsAutoVersionPath("zhipu-openai-completions")).toBe(true);
	});
});
