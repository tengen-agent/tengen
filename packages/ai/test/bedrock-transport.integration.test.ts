import { once } from "node:events";
import { createServer } from "node:http";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindSdkRoute } from "../src/provider-fetch.js";
import { streamSimpleBedrock } from "../src/providers/amazon-bedrock/stream.js";
import type { Model } from "../src/types.js";

// 仅把 SDK 的端点及凭据锁定为本地测试服务；保留真实签名、传输和错误解析。
const fixture = vi.hoisted(() => ({ endpoint: "", clients: new Set<object>() }));
vi.mock(import("@aws-sdk/client-bedrock-runtime"), async (importOriginal) => {
	const sdk = await importOriginal();
	return {
		...sdk,
		BedrockRuntimeClient: class extends sdk.BedrockRuntimeClient {
			constructor(config: BedrockRuntimeClientConfig = {}) {
				super({
					...config,
					endpoint: fixture.endpoint,
					region: "us-east-1",
					credentials: { accessKeyId: "test", secretAccessKey: "test" },
				});
				fixture.clients.add(this);
			}

			override destroy(): void {
				super.destroy();
				fixture.clients.delete(this);
			}
		},
	};
});

const model: Model<"bedrock-converse-stream"> = {
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	id: "test-model",
	name: "Bedrock",
	baseUrl: "https://provider.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

const servers = new Set<ReturnType<typeof createServer>>();
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const server of servers) {
		server.closeAllConnections();
		await server[Symbol.asyncDispose]();
	}
	servers.clear();
	expect(fixture.clients.size).toBe(0);
});

async function endpoint(name: string) {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(req.url ?? "");
		res.writeHead(400, { "Content-Type": "application/json", "x-amzn-errortype": "ValidationException" });
		res.end(JSON.stringify({ message: name }));
	});
	servers.add(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Missing test address");
	return { requests, url: `http://127.0.0.1:${addr.port}` };
}

function invoke(resolve?: (target?: string) => { proxyUrl?: string }) {
	const fetch = resolve
		? bindSdkRoute(async () => {
				throw new Error("Unexpected HTTP fetch");
			}, resolve)
		: undefined;
	return streamSimpleBedrock(
		model,
		{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
		{ fetch },
	).result();
}

describe("Bedrock SDK route", () => {
	it("honors explicit proxy and direct routing while unmanaged calls keep the environment proxy", async () => {
		const origin = await endpoint("origin response");
		const proxy = await endpoint("proxy response");
		fixture.endpoint = origin.url;
		for (const key of ["http_proxy", "HTTP_PROXY", "npm_config_http_proxy"]) vi.stubEnv(key, proxy.url);
		for (const key of ["NO_PROXY", "no_proxy", "npm_config_no_proxy"]) vi.stubEnv(key, "*");
		const proxied = await invoke((target) =>
			target && new URL(target).origin === origin.url ? { proxyUrl: proxy.url } : {},
		);
		expect(proxied.errorMessage).toContain("proxy response");
		expect(origin.requests).toHaveLength(0);
		for (const key of ["NO_PROXY", "no_proxy", "npm_config_no_proxy"]) vi.stubEnv(key, "");
		expect((await invoke(() => ({}))).errorMessage).toContain("origin response");
		expect((await invoke()).errorMessage).toContain("proxy response");
		expect(origin.requests).toEqual(["/model/test-model/converse-stream"]);
		expect(proxy.requests).toEqual(Array(2).fill(`${origin.url}/model/test-model/converse-stream`));
	});

	it("rejects a blocked route before any SDK request", async () => {
		const origin = await endpoint("origin response");
		fixture.endpoint = origin.url;
		for (const key of ["NO_PROXY", "no_proxy", "npm_config_no_proxy"]) vi.stubEnv(key, "*");
		const result = await invoke(() => {
			throw new Error("Proxy unavailable");
		});
		expect(result.errorMessage).toContain("Proxy unavailable");
		const invalid = await invoke(() => ({ proxyUrl: "invalid://user:test-secret@proxy.test" }));
		expect(invalid.errorMessage).toContain("Invalid Bedrock proxy configuration");
		expect(invalid.errorMessage).not.toContain("test-secret");
		expect(origin.requests).toHaveLength(0);
	});
});
