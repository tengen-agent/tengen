import { afterEach, describe, expect, it, vi } from "vitest";

const probes = vi.hoisted(() => ({
	tcp: vi.fn(() => ({ setTimeout: vi.fn(), once: vi.fn() })),
	udp: vi.fn(() => ({ on: vi.fn(), bind: vi.fn() })),
}));
vi.mock("node:net", () => ({ createConnection: probes.tcp }));
vi.mock("node:dgram", () => ({ createSocket: probes.udp }));
vi.mock("electron", () => ({ app: { on: vi.fn(), getVersion: () => "test" } }));
vi.mock("./logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), error: vi.fn() }),
	configureAppLogging: vi.fn(),
	patchConsoleToAppLogger: vi.fn(),
}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("主进程网络诊断", () => {
	it.each(["darwin", "linux", "win32"])("%s 仅在 macOS 触发局域网授权探针，不接管模型传输", async (platform) => {
		vi.resetModules();
		vi.stubGlobal("process", { ...process, on: vi.fn(), env: {}, platform });
		const original = globalThis.fetch;
		const diagnostics = await import("./diagnostics.js");
		diagnostics.installMainDiagnostics();
		diagnostics.registerLocalNetworkAccess();
		expect(globalThis.fetch).toBe(original);
		expect(diagnostics).not.toHaveProperty("desktopLanFetch");
		expect(probes.tcp.mock.calls.length > 0).toBe(platform === "darwin");
		expect(probes.udp.mock.calls.length > 0).toBe(platform === "darwin");
	});
});
