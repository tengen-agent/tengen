import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsConfig } from "./model-settings-service.js";

const mocks = vi.hoisted(() => ({
	config: { providers: {} } as ModelsConfig,
	fetch: vi.fn(),
}));

vi.mock("electron", () => ({ net: { fetch: async () => Response.error() } }));
vi.mock("../proxy/proxy-host.js", () => ({
	desktopModelFetch: (id: string) => {
		if (!mocks.config.providers[id]) throw new Error("Unknown provider");
		return mocks.fetch;
	},
}));

vi.mock("./model-settings-host.js", () => ({
	getDesktopModelSettingsService: () => ({
		getConfig: async () => mocks.config,
	}),
}));

vi.mock("./presets/models-dev.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./presets/models-dev.js")>();
	return {
		...actual,
		getCachedModelsDevCatalog: async () => null,
	};
});

function jsonResponse(body: unknown, init?: { ok?: boolean; status?: number; statusText?: string }): Response {
	const status = init?.status ?? 200;
	return {
		ok: init?.ok ?? (status >= 200 && status < 300),
		status,
		statusText: init?.statusText ?? (status === 200 ? "OK" : "Error"),
		json: async () => body,
	} as Response;
}

describe("fetchProviderModels", () => {
	beforeEach(() => {
		mocks.config = { providers: {} };
		mocks.fetch.mockReset();
	});

	it.each([
		["https://cc.example.com", "https://cc.example.com/v1/models"],
		["https://cc.example.com/", "https://cc.example.com/v1/models"],
		["https://cc.example.com/v1", "https://cc.example.com/v1/models"],
		["https://cc.example.com/v1/", "https://cc.example.com/v1/models"],
		["https://cc.example.com/proxy/v1", "https://cc.example.com/proxy/v1/models"],
		["https://cc.example.com/proxy", "https://cc.example.com/proxy/v1/models"],
		["https://cc.example.com/v1beta", "https://cc.example.com/v1beta/v1/models"],
	] as const)("anthropic-messages 服务商配置 baseUrl=%s 时请求 %s 且不重复拼接 /v1", async (baseUrl, expectedUrl) => {
		mocks.config = {
			providers: {
				cc: {
					api: "anthropic-messages",
					baseUrl,
					apiKey: "sk-ant-api-test",
				},
			},
		};
		const seen: Array<{ url: string; headers: Record<string, string> }> = [];
		mocks.fetch.mockImplementation(async (url: string, init?: { headers?: Record<string, string> }) => {
			seen.push({ url, headers: { ...init?.headers } });
			return jsonResponse({ data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }] });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("cc");

		expect(result.error).toBeUndefined();
		expect(result.models).toEqual([{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }]);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.url).toBe(expectedUrl);
		expect(seen[0]?.headers).toMatchObject({
			Authorization: "Bearer sk-ant-api-test",
			"anthropic-version": "2026-10-21",
		});
		expect(seen[0]?.headers["x-api-key"]).toBeUndefined();
	});

	it("anthropic-messages 的 /v1/models 返回 404 时回退到 /models", async () => {
		mocks.config = {
			providers: {
				cc: {
					api: "anthropic-messages",
					baseUrl: "https://cc.example.com/custom",
					apiKey: "sk-ant-api-test",
				},
			},
		};
		const urls: string[] = [];
		mocks.fetch.mockImplementation(async (url: string) => {
			urls.push(url);
			if (url.endsWith("/v1/models"))
				return jsonResponse({ error: "not found" }, { status: 404, statusText: "Not Found" });
			return jsonResponse({ data: [{ id: "claude-sonnet-5-5" }] });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("cc");

		expect(result.error).toBeUndefined();
		expect(urls).toEqual(["https://cc.example.com/custom/v1/models", "https://cc.example.com/custom/models"]);
		expect(result.models.map((m) => m.id)).toEqual(["claude-sonnet-5-5"]);
	});

	it("列表鉴权失败时返回状态码且释放未消费的响应体", async () => {
		mocks.config = { providers: { demo: { baseUrl: "https://list.test/v1" } } };
		const response = new Response("Credentials expired", { status: 401, statusText: "Unauthorized" });
		mocks.fetch.mockResolvedValue(response);
		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("demo");
		expect(result.models).toEqual([]);
		expect(result.error).toContain("401 Unauthorized");
		expect(response.bodyUsed).toBe(true);
	});

	it("anthropic-messages 显式配置 x-api-key 自定义头时保留自定义头且不注入 Bearer", async () => {
		mocks.config = {
			providers: {
				cc: {
					api: "anthropic-messages",
					baseUrl: "https://cc.example.com",
					apiKey: "sk-ignored-when-header-set",
					headers: { "x-api-key": "sk-custom-header-key" },
				},
			},
		};
		const seenHeaders: Array<Record<string, string>> = [];
		mocks.fetch.mockImplementation(async (_url: string, init?: { headers?: Record<string, string> }) => {
			seenHeaders.push({ ...init?.headers });
			return jsonResponse({ data: [{ id: "claude-sonnet-5-5" }] });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("cc");

		expect(result.error).toBeUndefined();
		expect(result.models.map((m) => m.id)).toEqual(["claude-sonnet-5-5"]);
		expect(seenHeaders).toEqual([
			{
				"x-api-key": "sk-custom-header-key",
				"anthropic-version": "2026-10-21",
			},
		]);
	});

	it("anthropic-messages 使用 OAuth token 或 authHeader 时直接走 Bearer 鉴权且保留自定义请求头", async () => {
		mocks.config = {
			providers: {
				cc: {
					api: "anthropic-messages",
					baseUrl: "https://cc.example.com/v1",
					apiKey: "sk-ant-oat-secret",
					headers: { "anthropic-version": "2024-01-01" },
				},
			},
		};
		const seenHeaders: Array<Record<string, string>> = [];
		mocks.fetch.mockImplementation(async (_url: string, init?: { headers?: Record<string, string> }) => {
			seenHeaders.push({ ...init?.headers });
			return jsonResponse({ data: [{ id: "claude-sonnet-5-5" }] });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("cc");

		expect(result.error).toBeUndefined();
		expect(seenHeaders).toEqual([
			{
				Authorization: "Bearer sk-ant-oat-secret",
				"anthropic-version": "2024-01-01",
			},
		]);
	});

	it.each([
		["openai-completions", "https://api.deepseek.com", undefined, "https://api.deepseek.com/v1/models"],
		["openai-responses", "https://gw.example.com/", true, "https://gw.example.com/v1/models"],
		["openai-completions", "https://api.deepseek.com", false, "https://api.deepseek.com/models"],
		[
			"openai-completions",
			"https://open.bigmodel.cn/api/paas/v4",
			true,
			"https://open.bigmodel.cn/api/paas/v4/models",
		],
		["openai-completions", "https://gw.example.com/v1", false, "https://gw.example.com/v1/models"],
	] as const)(
		"%s 服务商 baseUrl=%s、autoVersionPath=%s 时请求 %s 并使用 Bearer 鉴权",
		async (api, baseUrl, autoVersionPath, expectedUrl) => {
			mocks.config = {
				providers: {
					deepseek: {
						api,
						baseUrl,
						apiKey: "sk-ds-key",
						...(autoVersionPath === undefined ? {} : { autoVersionPath }),
					},
				},
			};
			const seen: Array<{ url: string; headers: Record<string, string> }> = [];
			mocks.fetch.mockImplementation(async (url: string, init?: { headers?: Record<string, string> }) => {
				seen.push({ url, headers: { ...init?.headers } });
				return jsonResponse({ data: [{ id: "deepseek-chat" }] });
			});

			const { fetchProviderModels } = await import("./fetch-models.js");
			const result = await fetchProviderModels("deepseek");

			expect(result.error).toBeUndefined();
			expect(result.models.map((m) => m.id)).toEqual(["deepseek-chat"]);
			expect(seen).toEqual([{ url: expectedUrl, headers: { Authorization: "Bearer sk-ds-key" } }]);
		},
	);

	it("网关对模型列表路径返回 200 前端页面时报告不可识别并带上实际请求地址", async () => {
		mocks.config = {
			providers: { gw: { api: "openai-completions", baseUrl: "https://gw.example.com?tenant=secret", apiKey: "k" } },
		};
		mocks.fetch.mockResolvedValue(new Response("<!doctype html><html></html>", { status: 200 }));

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("gw");

		expect(result.models).toEqual([]);
		expect(result.error).toBe("接口未返回可识别的模型列表（GET https://gw.example.com/v1/models）");
	});

	it("anthropic-messages 的 /v1/models 返回前端页面时同样回退到 /models", async () => {
		mocks.config = {
			providers: { cc: { api: "anthropic-messages", baseUrl: "https://cc.example.com", apiKey: "k" } },
		};
		const urls: string[] = [];
		mocks.fetch.mockImplementation(async (url: string) => {
			urls.push(url);
			if (url.endsWith("/v1/models")) return new Response("<html></html>", { status: 200 });
			return jsonResponse({ data: [{ id: "claude-sonnet-5-5" }] });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("cc");

		expect(result.error).toBeUndefined();
		expect(urls).toEqual(["https://cc.example.com/v1/models", "https://cc.example.com/models"]);
	});

	it.each([
		[
			"https://generativelanguage.googleapis.com",
			undefined,
			"https://generativelanguage.googleapis.com/v1beta/models",
		],
		[
			"https://generativelanguage.googleapis.com/v1beta",
			true,
			"https://generativelanguage.googleapis.com/v1beta/models",
		],
		["https://gw.example.com/gemini", false, "https://gw.example.com/gemini/models"],
	] as const)(
		"Gemini 原生端点 baseUrl=%s、autoVersionPath=%s 时用 x-goog-api-key 请求 %s",
		async (baseUrl, autoVersionPath, expectedUrl) => {
			mocks.config = {
				providers: {
					gemini: {
						api: "google-generative-ai",
						baseUrl,
						apiKey: "AIza-test",
						...(autoVersionPath === undefined ? {} : { autoVersionPath }),
					},
				},
			};
			const seen: Array<{ url: string; headers: Record<string, string> }> = [];
			mocks.fetch.mockImplementation(async (url: string, init?: { headers?: Record<string, string> }) => {
				seen.push({ url, headers: { ...init?.headers } });
				return jsonResponse({ models: [{ name: "models/gemini-2.5-pro" }] });
			});

			const { fetchProviderModels } = await import("./fetch-models.js");
			const result = await fetchProviderModels("gemini");

			expect(result.error).toBeUndefined();
			expect(result.models.map((m) => m.id)).toEqual(["gemini-2.5-pro"]);
			expect(seen).toEqual([{ url: expectedUrl, headers: { "x-goog-api-key": "AIza-test" } }]);
		},
	);

	it("Gemini 网关拒绝 x-goog-api-key 时退回 Bearer 鉴权", async () => {
		mocks.config = {
			providers: { gemini: { api: "google-generative-ai", baseUrl: "https://gw.example.com", apiKey: "sk-gw" } },
		};
		const seen: Array<Record<string, string>> = [];
		mocks.fetch.mockImplementation(async (_url: string, init?: { headers?: Record<string, string> }) => {
			seen.push({ ...init?.headers });
			if (init?.headers?.["x-goog-api-key"]) return new Response("unauthorized", { status: 401 });
			return jsonResponse({ data: [{ id: "gemini-2.5-flash" }] });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("gemini");

		expect(result.error).toBeUndefined();
		expect(result.models.map((m) => m.id)).toEqual(["gemini-2.5-flash"]);
		expect(seen).toEqual([{ "x-goog-api-key": "sk-gw" }, { Authorization: "Bearer sk-gw" }]);
	});

	it.each([
		["https://gw.example.com", undefined, "https://gw.example.com/v1beta/models", "https://gw.example.com/v1/models"],
		[
			"https://gw.example.com/v1beta/",
			true,
			"https://gw.example.com/v1beta/models",
			"https://gw.example.com/v1/models",
		],
		[
			"https://gw.example.com/gemini",
			false,
			"https://gw.example.com/gemini/models",
			"https://gw.example.com/gemini/v1/models",
		],
	] as const)(
		"Gemini 端点 baseUrl=%s、autoVersionPath=%s 的原生列表 %s 404 时回退 %s",
		async (baseUrl, autoVersionPath, nativeUrl, fallbackUrl) => {
			mocks.config = {
				providers: {
					gemini: {
						api: "google-generative-ai",
						baseUrl,
						apiKey: "sk-gw",
						...(autoVersionPath === undefined ? {} : { autoVersionPath }),
					},
				},
			};
			const seen: Array<{ url: string; headers: Record<string, string> }> = [];
			mocks.fetch.mockImplementation(async (url: string, init?: { headers?: Record<string, string> }) => {
				seen.push({ url, headers: { ...init?.headers } });
				if (url === nativeUrl) return new Response("not found", { status: 404, statusText: "Not Found" });
				// 聚合网关的 OpenAI 兼容列表只认 Bearer。
				if (init?.headers?.["x-goog-api-key"]) return new Response("unauthorized", { status: 401 });
				return jsonResponse({ data: [{ id: "gemini-2.5-pro" }] });
			});

			const { fetchProviderModels } = await import("./fetch-models.js");
			const result = await fetchProviderModels("gemini");

			expect(result.error).toBeUndefined();
			expect(result.models.map((m) => m.id)).toEqual(["gemini-2.5-pro"]);
			expect(seen).toEqual([
				{ url: nativeUrl, headers: { "x-goog-api-key": "sk-gw" } },
				{ url: fallbackUrl, headers: { "x-goog-api-key": "sk-gw" } },
				{ url: fallbackUrl, headers: { Authorization: "Bearer sk-gw" } },
			]);
		},
	);

	it("Gemini 端点原生地址与回退地址相同时只请求一次，并报告实际地址", async () => {
		mocks.config = {
			providers: { gemini: { api: "google-generative-ai", baseUrl: "https://gw.example.com/v1", apiKey: "k" } },
		};
		const urls: string[] = [];
		mocks.fetch.mockImplementation(async (url: string) => {
			urls.push(url);
			return new Response("not found", { status: 404, statusText: "Not Found" });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		const result = await fetchProviderModels("gemini");

		expect(urls).toEqual(["https://gw.example.com/v1/models"]);
		expect(result.error).toBe("接口返回 404 Not Found（GET https://gw.example.com/v1/models）");
	});

	it("OpenAI 系端点不尝试 Gemini 的 /v1/models 回退", async () => {
		mocks.config = {
			providers: {
				root: { api: "openai-completions", baseUrl: "https://gw.example.com", autoVersionPath: false, apiKey: "k" },
			},
		};
		const urls: string[] = [];
		mocks.fetch.mockImplementation(async (url: string) => {
			urls.push(url);
			return new Response("not found", { status: 404, statusText: "Not Found" });
		});

		const { fetchProviderModels } = await import("./fetch-models.js");
		await fetchProviderModels("root");

		expect(urls).toEqual(["https://gw.example.com/models"]);
	});
});
