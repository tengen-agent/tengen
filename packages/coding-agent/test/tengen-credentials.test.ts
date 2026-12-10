import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	loadTengenCredentials,
	normalizeTengenBaseUrl,
	tengenApiUrl,
	tengenCredentialsPath,
} from "@tengen/runtime-node/mcp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ENV_KEYS = ["TENGEN_HOME", "TENGEN_API_TOKEN", "TENGEN_API_BASE_URL", "TENGEN_SERVER_URL"] as const;

describe("tengen credentials", () => {
	let home: string;
	let saved: Record<string, string | undefined>;

	beforeEach(() => {
		saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
		for (const key of ENV_KEYS) delete process.env[key];
		home = mkdtempSync(join(tmpdir(), "tengen-creds-"));
		process.env.TENGEN_HOME = home;
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	function writeAuthFile(payload: unknown): void {
		writeFileSync(tengenCredentialsPath(), JSON.stringify(payload));
	}

	it("从 auth.json 读出凭据", () => {
		writeAuthFile({ baseUrl: "https://api.example.com", token: "tok" });

		expect(loadTengenCredentials()).toEqual({ baseUrl: "https://api.example.com", token: "tok" });
	});

	it("显式运行时目录不会读取用户默认凭据", () => {
		writeAuthFile({ baseUrl: "https://default.example.com", token: "default" });
		const isolatedHome = join(home, "isolated");
		mkdirSync(isolatedHome);

		expect(loadTengenCredentials(isolatedHome)).toBeNull();
		writeFileSync(
			tengenCredentialsPath(isolatedHome),
			JSON.stringify({ baseUrl: "https://isolated.example.com", token: "isolated" }),
		);
		expect(loadTengenCredentials(isolatedHome)).toEqual({
			baseUrl: "https://isolated.example.com",
			token: "isolated",
		});
	});

	it("文件不存在时返回 null 而不是抛错", () => {
		// 未登录是常态，不是异常；抛 ENOENT 会让调用方无从下手
		expect(loadTengenCredentials()).toBeNull();
	});

	it("文件内容损坏时返回 null", () => {
		writeFileSync(tengenCredentialsPath(), "{ not json");

		expect(loadTengenCredentials()).toBeNull();
	});

	it("缺 token 或缺 baseUrl 都视为未登录", () => {
		writeAuthFile({ baseUrl: "https://api.example.com" });
		expect(loadTengenCredentials()).toBeNull();

		writeAuthFile({ token: "tok" });
		expect(loadTengenCredentials()).toBeNull();
	});

	it("环境变量优先于文件", () => {
		writeAuthFile({ baseUrl: "https://file.example.com", token: "file-token" });
		process.env.TENGEN_API_TOKEN = "env-token";
		process.env.TENGEN_API_BASE_URL = "https://env.example.com";

		expect(loadTengenCredentials()).toEqual({ baseUrl: "https://env.example.com", token: "env-token" });
	});

	it("TENGEN_SERVER_URL 可作为 baseUrl 来源", () => {
		// 桌面端给子进程注入的是这个变量
		process.env.TENGEN_API_TOKEN = "env-token";
		process.env.TENGEN_SERVER_URL = "https://desktop.example.com/api/v1";

		expect(loadTengenCredentials()).toEqual({ baseUrl: "https://desktop.example.com", token: "env-token" });
	});

	it("每次调用都重读文件，不缓存", () => {
		// token 会轮换，缓存住就等于把过期凭据钉死在连接上
		writeAuthFile({ baseUrl: "https://api.example.com", token: "old" });
		expect(loadTengenCredentials()?.token).toBe("old");

		writeAuthFile({ baseUrl: "https://api.example.com", token: "new" });
		expect(loadTengenCredentials()?.token).toBe("new");
	});
});

describe("normalizeTengenBaseUrl", () => {
	it("剥掉尾部斜杠与 API 前缀", () => {
		expect(normalizeTengenBaseUrl("https://a.com/")).toBe("https://a.com");
		expect(normalizeTengenBaseUrl("https://a.com/api/v1")).toBe("https://a.com");
		expect(normalizeTengenBaseUrl("https://a.com/api/v2/")).toBe("https://a.com");
	});

	it("路径中段的 api/v1 不动", () => {
		// 只剥尾部，否则会误伤把服务挂在子路径下的部署
		expect(normalizeTengenBaseUrl("https://a.com/api/v1/gateway")).toBe("https://a.com/api/v1/gateway");
	});
});

describe("tengenApiUrl", () => {
	it("两种 baseUrl 写法拼出同一个 URL", () => {
		// 不归一就会拼出 /api/v1/api/v1/... 而 404
		expect(tengenApiUrl("https://a.com", "/mcp")).toBe("https://a.com/api/v1/mcp");
		expect(tengenApiUrl("https://a.com/api/v1", "/mcp")).toBe("https://a.com/api/v1/mcp");
	});
});
