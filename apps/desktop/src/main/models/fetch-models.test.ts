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

	it("非 Anthropic 服务商保持直接请求 {baseUrl}/models 与 Bearer 鉴权", async () => {
		mocks.config = {
			providers: {
				deepseek: {
					api: "openai-completions",
					baseUrl: "https://api.deepseek.com",
					apiKey: "sk-ds-key",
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
		expect(seen).toEqual([
			{
				url: "https://api.deepseek.com/models",
				headers: { Authorization: "Bearer sk-ds-key" },
			},
		]);
	});
});
