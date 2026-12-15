import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TENGEN_HOME_ENV } from "@tengen/action-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let home: string;
let file: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "tengen-http3-"));
	file = join(home, "desktop-config.json");
	vi.stubEnv(TENGEN_HOME_ENV, home);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

async function launch(initial: string[] = []) {
	vi.resetModules();
	const switches = new Set(initial);
	const commandLine = {
		appendSwitch: (name: string) => {
			switches.add(name);
		},
		hasSwitch: (name: string) => switches.has(name),
	};
	const { configureChromiumHttp3 } = await import("../bootstrap/chromium-http3.js");
	configureChromiumHttp3(commandLine, home, false);
	const service = await import("./chromium-http3.js");
	return { ...service, switches };
}

describe("通用设置的 Chromium HTTP/3 偏好", () => {
	it("首次启动禁用，保存后提示重启，改回即取消提示，重新启动按磁盘偏好生效", async () => {
		const app = await launch();
		expect(app.switches.has("disable-quic")).toBe(true);
		expect(await app.getChromiumHttp3Settings()).toEqual({
			enabled: false,
			enabledAtLaunch: false,
			restartRequired: false,
			disabledByCommandLine: false,
		});
		expect(await app.setChromiumHttp3(true)).toMatchObject({
			enabled: true,
			enabledAtLaunch: false,
			restartRequired: true,
		});
		expect(await app.setChromiumHttp3(false)).toMatchObject({ enabled: false, restartRequired: false });
		await app.setChromiumHttp3(true);
		expect(app.switches.has("disable-quic")).toBe(true);
		const restarted = await launch();
		expect(restarted.switches.has("disable-quic")).toBe(false);
		expect(await restarted.getChromiumHttp3Settings()).toMatchObject({
			enabled: true,
			enabledAtLaunch: true,
			restartRequired: false,
		});
		expect(await restarted.setChromiumHttp3(false)).toMatchObject({ enabled: false, restartRequired: true });
		expect((await launch()).switches.has("disable-quic")).toBe(true);
	}, 20_000);

	it.each([
		[{ modelHttp3: true }, true],
		[{ modelHttp3: false }, false],
		[{ modelHttp3: "yes" }, false],
		[{ modelHttp3: true, chromiumHttp3: false }, false],
		[{ modelHttp3: true, chromiumHttp3: 1 }, false],
		[{ modelHttp3: false, chromiumHttp3: true }, true],
	] as const)("升级 %j，启动只读，首次读取后仅保存新键", async (config, enabled) => {
		const raw = JSON.stringify({ schemaVersion: 2, customField: "kept", ...config });
		await writeFile(file, raw);
		const app = await launch();
		expect(await readFile(file, "utf8")).toBe(raw);
		expect(await app.getChromiumHttp3Settings()).toMatchObject({
			enabled,
			enabledAtLaunch: enabled,
			restartRequired: false,
		});
		const saved = JSON.parse(await readFile(file, "utf8"));
		expect(saved).toMatchObject({ chromiumHttp3: enabled, customField: "kept", schemaVersion: 3 });
		expect(saved).not.toHaveProperty("modelHttp3");
	});

	it("外部禁用优先，不反复提示重启", async () => {
		await writeFile(file, JSON.stringify({ modelHttp3: true }));
		const app = await launch(["disable-quic"]);
		expect(await app.getChromiumHttp3Settings()).toEqual({
			enabled: true,
			enabledAtLaunch: false,
			restartRequired: false,
			disabledByCommandLine: true,
		});
	});

	it("拒绝非布尔值，不写盘", async () => {
		const app = await launch();
		await expect(app.setChromiumHttp3("false")).rejects.toThrow("Invalid HTTP/3 preference");
		await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each(["{", "[]", "null", '{"schemaVersion":999,"custom":true}'])("不覆盖损坏或未来版本的配置 %s", async (raw) => {
		await writeFile(file, raw);
		const app = await launch();
		expect((await app.getChromiumHttp3Settings()).enabled).toBe(false);
		await expect(app.setChromiumHttp3(true)).rejects.toThrow(/config/);
		expect(await readFile(file, "utf8")).toBe(raw);
	});
});
