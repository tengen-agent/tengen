import { afterEach, describe, expect, it, vi } from "vitest";
import { probeModelProvider } from "./probe.js";

const probeFetch = vi.hoisted(() => vi.fn<typeof globalThis.fetch>());
vi.mock("electron", () => ({ net: { fetch: async () => Response.error() } }));
vi.mock("./model-settings-service.js", () => ({ getModelsConfigPath: () => "models.json" }));
vi.mock("node:fs/promises", () => ({
	readFile: async () => JSON.stringify({ providers: { demo: { baseUrl: "https://gateway.test/v1?key=test-token" } } }),
}));
vi.mock("../proxy/proxy-host.js", () => ({
	desktopModelFetch: (id: string) => {
		if (id !== "demo") throw new Error("Unexpected provider");
		return probeFetch;
	},
}));

const ref = { provider: "demo", model: "sample" };

describe("probeModelProvider", () => {
	afterEach(() => {
		vi.useRealTimers();
		probeFetch.mockReset();
	});

	it("沿供应商路由只探测源站，鉴权失败仍代表网络可达", async () => {
		const response = new Response("Unauthorized", { status: 401 });
		probeFetch.mockImplementation(async (input, init) => {
			if (input !== "https://gateway.test" || init?.method !== "GET" || init.headers)
				throw new Error("Unexpected probe");
			return response;
		});
		expect(await probeModelProvider(ref)).toMatchObject({ ok: true });
		expect(response.bodyUsed).toBe(true);
	});

	it("阻塞在网络层时五秒后取消，错误中不保留目标地址", async () => {
		vi.useFakeTimers();
		probeFetch.mockImplementation(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("Timeout https://gateway.test/")));
				}),
		);
		const pending = probeModelProvider(ref);
		await vi.advanceTimersByTimeAsync(5_000);
		const result = await pending;
		expect(result.ok).toBe(false);
		expect(result.error).toContain("Timeout");
		expect(result.error).not.toContain("gateway.test");
	});
});
