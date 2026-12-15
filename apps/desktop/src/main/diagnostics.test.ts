import { afterEach, describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({
	partitions: [] as string[],
	proxyModes: [] as string[],
	ready: Promise.resolve(),
	requests: [] as Request[],
	errors: [] as unknown[][],
	failure: undefined as Error | undefined,
}));
vi.mock("electron", () => ({
	app: { on: vi.fn(), getVersion: () => "test" },
	session: {
		defaultSession: { resolveProxy: async () => "PROXY proxy.test:8080; DIRECT" },
		fromPartition(partition: string) {
			network.partitions.push(partition);
			let direct = false;
			return {
				async setProxy({ mode }: { mode: string }) {
					network.proxyModes.push(mode);
					await network.ready;
					direct = mode === "direct";
				},
				async fetch(input: RequestInfo, init: RequestInit) {
					if (!direct) throw new Error("LAN request before direct proxy setup");
					const request = new Request(input, init);
					network.requests.push(request);
					if (network.failure) throw network.failure;
					return new Response(`data: ${await request.text()}\n\n`);
				},
			};
		},
	},
}));
vi.mock("./logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), error: (...args: unknown[]) => network.errors.push(args) }),
	configureAppLogging: vi.fn(),
	patchConsoleToAppLogger: vi.fn(),
}));

async function loadDiagnostics(platform: NodeJS.Platform) {
	vi.resetModules();
	// 模拟 Electron 主进程，不给测试运行器注册异常处理器，也不读取真实环境变量。
	vi.stubGlobal("process", { ...process, on: vi.fn(), env: {}, platform });
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		network.requests.push(new Request(input, init));
		throw new Error("Unexpected global fetch");
	});
	return import("./diagnostics.js");
}

async function loadLanFetch() {
	const { desktopLanFetch } = await loadDiagnostics("darwin");
	if (!desktopLanFetch) throw new Error("Expected macOS LAN transport");
	return desktopLanFetch;
}

afterEach(() => {
	vi.unstubAllGlobals();
	network.requests.length = 0;
	network.errors.length = 0;
	network.partitions.length = 0;
	network.proxyModes.length = 0;
	network.ready = Promise.resolve();
	network.failure = undefined;
});

describe("主进程网络诊断", () => {
	it("安装诊断不替换进程 fetch", async () => {
		const { installMainDiagnostics } = await loadDiagnostics("darwin");
		const original = globalThis.fetch;
		installMainDiagnostics();
		expect(globalThis.fetch).toBe(original);
	});

	it.each(["linux", "win32"] as const)("%s 不暴露 Chromium LAN 传输", async (platform) => {
		expect((await loadDiagnostics(platform)).desktopLanFetch).toBeUndefined();
	});

	it("macOS 保留请求参数和响应流，阻止会话凭据和未经验证的重定向", async () => {
		const fetch = await loadLanFetch();
		const url = new URL("http://model.local/v1/responses");
		const controller = new AbortController();
		const result = await fetch(url, { method: "POST", body: "prompt", signal: controller.signal });
		await expect(result.text()).resolves.toBe("data: prompt\n\n");
		expect(network.requests).toMatchObject([
			{ url: url.href, method: "POST", credentials: "omit", redirect: "error" },
		]);
		controller.abort();
		expect(network.requests[0]?.signal.aborted).toBe(true);
	});

	it("浏览器使用代理时，并发 LAN 请求共用一个延迟初始化的内存直连分区", async () => {
		const fetch = await loadLanFetch();
		expect(network.partitions).toEqual([]);
		let ready!: () => void;
		network.ready = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const pending = Promise.all([fetch("http://model.local/a"), fetch("http://model.local/b")]);
		expect(network.requests).toEqual([]);
		ready();
		await pending;
		await fetch("http://model.local/c");
		expect(network.partitions).toEqual([expect.stringMatching(/^(?!persist:).+/)]);
		expect(network.proxyModes).toEqual(["direct"]);
		expect(network.requests.map((request) => new URL(request.url).pathname)).toEqual(["/a", "/b", "/c"]);
	});

	it("直连配置失败时不发送请求，下一次使用时重新初始化", async () => {
		const fetch = await loadLanFetch();
		const error = new Error("net::ERR_FAILED at http://secret.local?key=test");
		network.ready = Promise.reject(error);
		await expect(fetch("http://model.local")).rejects.toBe(error);
		expect(network.requests).toEqual([]);
		expect(network.errors).toEqual([["fetch failed", { via: "chromium-lan", code: "ERR_FAILED" }]]);
		network.ready = Promise.resolve();
		await expect(fetch("http://model.local")).resolves.toMatchObject({ status: 200 });
	});

	it("等待直连分区时收到取消，不再发出请求", async () => {
		const fetch = await loadLanFetch();
		const controller = new AbortController();
		const pending = fetch(new Request("http://model.local", { signal: controller.signal }));
		controller.abort(new DOMException("cancelled", "McpSetupLoginCancelled"));
		await expect(pending).rejects.toMatchObject({ name: "McpSetupLoginCancelled" });
		expect(network.requests).toEqual([]);
		expect(network.errors).toEqual([]);
	});

	it("连接失败只记录脱敏错误码，保留错误对象，不重发", async () => {
		const fetch = await loadLanFetch();
		const target = "http://model.local/secret?key=test";
		network.failure = new Error(`net::ERR_CONNECTION_RESET at ${target}`);
		await expect(fetch(target)).rejects.toBe(network.failure);
		expect(network.errors).toEqual([["fetch failed", { via: "chromium-lan", code: "ERR_CONNECTION_RESET" }]]);
		expect(network.requests.map((request) => request.url)).toEqual([target]);
	});
});
