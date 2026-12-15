import { once } from "node:events";
import { createServer } from "node:http";
import type { Api, AssistantMessage, Model, StreamOptions } from "@tengen/ai";
import { currentProviderTransport, getDefaultAdapterRegistry, LanguageModelStream, streamSimple } from "@tengen/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyDesktopProxy, closeDesktopProxy, desktopModelFetch, type ProxyRuntimeOptions } from "./proxy-runtime.js";
import { DEFAULT_PROXY_CONFIG, type DesktopProxyConfig } from "./proxy-settings.js";

vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

function proxyConfig(overrides: Partial<DesktopProxyConfig> = {}): DesktopProxyConfig {
	return { ...DEFAULT_PROXY_CONFIG, enabled: true, host: "proxy.example.com", port: 3128, ...overrides };
}

function model(provider: string, api: Api = "openai-completions", baseUrl = "https://provider.test"): Model<Api> {
	return {
		id: "m",
		name: "M",
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function doneMessage(target: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: target.api,
		provider: target.provider,
		model: target.id,
		usage: {
			input: 0,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

/** 从真正的 streamSimple 入口跑一次，拿到 Provider 适配器实际收到的 options。 */
async function optionsSeenByProvider(target: Model<Api>): Promise<StreamOptions | undefined> {
	const registry = getDefaultAdapterRegistry();
	const original = registry.get(target.api);
	if (!original) throw new Error(`Expected a built-in adapter for ${target.api}`);
	let seen: StreamOptions | undefined;

	registry.register(
		{
			api: target.api,
			async stream(request) {
				seen = request.options;
				const events = new LanguageModelStream();
				events.push({ type: "done", reason: "stop", message: doneMessage(target) });
				return { events, result: events.result() };
			},
			async streamSimple(request) {
				seen = request.options;
				const events = new LanguageModelStream();
				events.push({ type: "done", reason: "stop", message: doneMessage(target) });
				return { events, result: events.result() };
			},
		},
		{ replace: true, sourceId: "proxy-runtime-test" },
	);

	try {
		await streamSimple(target, { messages: [] }).result();
		return seen;
	} finally {
		registry.register(original, { replace: true, sourceId: "built-in" });
	}
}

function harness(readProviderUseProxy: ProxyRuntimeOptions["readProviderUseProxy"] = () => undefined) {
	const env: NodeJS.ProcessEnv = {};
	const options: ProxyRuntimeOptions = { env, readProviderUseProxy };
	return { env, options };
}

const servers = new Set<ReturnType<typeof createServer>>();
async function localModel() {
	const requests: string[] = [];
	const server = createServer((request, response) => {
		requests.push(`${request.method} ${request.url}`);
		response.end("lan");
	});
	servers.add(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing test listener");
	return { url: `http://127.0.0.1:${address.port}/v1`, requests };
}

afterEach(async () => {
	await closeDesktopProxy();
	for (const server of servers) server.close();
	servers.clear();
});

describe("应用代理设置流程", () => {
	it("代理无效且本地 baseUrl 被公网 gatewayUrl 覆盖时不得漏到默认出口", async () => {
		const h = harness();
		await applyDesktopProxy(proxyConfig({ host: "" }), h.options);
		const remote = {
			...model("gateway", "openai-responses", "http://127.0.0.1"),
			gatewayUrl: "https://gateway.test",
		};
		const injected = (await optionsSeenByProvider(remote))?.fetch;
		expect(injected).toBeTypeOf("function");
		await expect(injected?.(remote.gatewayUrl)).rejects.toThrow(/invalid/i);
	});
	it("正常配置也注入显式 HTTP 传输，不改进程全局 fetch", async () => {
		const h = harness();
		const original = globalThis.fetch;
		expect(await applyDesktopProxy(proxyConfig(), h.options)).toEqual({
			mode: "proxy",
			target: "proxy.example.com:3128",
		});
		for (const api of [
			"openai-completions",
			"anthropic-messages",
			"google-generative-ai",
			"google-vertex",
			"bedrock-converse-stream",
		]) {
			expect((await optionsSeenByProvider(model("vendor", api)))?.fetch).toBeTypeOf("function");
		}
		expect(globalThis.fetch).toBe(original);
	});

	it("本地网关优先，代理无效也可访问；公网不得以本机为跳板绕过拒绝", async () => {
		const h = harness();
		const state = await applyDesktopProxy(proxyConfig({ host: "" }), h.options);
		expect(state).toEqual({ mode: "invalid" });
		const { url: gatewayUrl, requests } = await localModel();
		const remote = { ...model("gateway"), gatewayUrl };
		const injected = (await optionsSeenByProvider(remote))?.fetch;
		expect(await (await injected?.(gatewayUrl, { method: "POST", body: "prompt" }))?.text()).toBe("lan");
		await expect(injected?.(remote.baseUrl)).rejects.toThrow(/invalid/i);
		expect(requests).toEqual(["POST /v1"]);
		expect(h.env.HTTPS_PROXY).toBeUndefined();
	});

	it("修改代理时长期持有的媒体调用刷新路由，旧实例拒绝新请求，关闭后解除注册", async () => {
		const h = harness();
		await applyDesktopProxy(proxyConfig(), h.options);
		const old = currentProviderTransport();
		const media = desktopModelFetch("image");
		await applyDesktopProxy(proxyConfig({ host: "other.test" }), h.options);
		expect(h.env.HTTPS_PROXY).toBe("http://other.test:3128");
		await expect(old?.fetchFor()("http://127.0.0.1")).rejects.toThrow(/retired/i);
		await applyDesktopProxy(proxyConfig({ host: "" }), h.options);
		await expect(media("https://image.test")).rejects.toThrow(/invalid/i);
		expect(await applyDesktopProxy(undefined, h.options)).toEqual({ mode: "direct" });
		const { url } = await localModel();
		expect(await (await media(url)).text()).toBe("lan");
		await closeDesktopProxy();
		expect(currentProviderTransport()).toBeUndefined();
		await expect(media("https://image.test")).rejects.toThrow(/not initialized/);
	});
});

describe("代理环境变量", () => {
	it("启用后写入代理与环回豁免，供本地命令、Go sidecar 与 Bedrock 跟随", async () => {
		const h = harness();

		await applyDesktopProxy(proxyConfig({ username: "u", password: "p" }), h.options);

		expect(h.env.HTTPS_PROXY).toBe("http://u:p@proxy.example.com:3128");
		expect(h.env.http_proxy).toBe("http://u:p@proxy.example.com:3128");
		expect(h.env.NO_PROXY).toContain("127.0.0.1");
	});

	it("关闭后还原用户本来就导出的代理变量，而不是把它删掉", async () => {
		const h = harness();
		h.env.HTTPS_PROXY = "http://shell.example.com:8080";

		await applyDesktopProxy(proxyConfig(), h.options);
		expect(h.env.HTTPS_PROXY).toBe("http://proxy.example.com:3128");

		await applyDesktopProxy(proxyConfig({ enabled: false }), h.options);
		expect(h.env.HTTPS_PROXY).toBe("http://shell.example.com:8080");
		expect(h.env.HTTP_PROXY).toBeUndefined();
	});
});
