import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TENGEN_HOME_ENV } from "@tengen/action-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const temporaryRoots: string[] = [];
let previousHome: string | undefined;

/** 配置路径与「本次启动生效状态」都是模块级的，每个用例重新加载模块并换一个 TENGEN_HOME。 */
async function loadWithConfig(config: Record<string, unknown> | undefined) {
	const home = await mkdtemp(join(tmpdir(), "tengen-http3-"));
	temporaryRoots.push(home);
	process.env[TENGEN_HOME_ENV] = home;
	if (config) await writeFile(join(home, "desktop-config.json"), JSON.stringify(config), "utf8");
	vi.resetModules();
	const module = await import("./model-http3.js");
	const readDisk = async () =>
		JSON.parse(await readFile(join(home, "desktop-config.json"), "utf8")) as Record<string, unknown>;
	return { ...module, readDisk };
}

function fakeCommandLine(initial: readonly string[] = []) {
	const switches = new Set(initial);
	return {
		switches,
		appendSwitch: (name: string) => {
			switches.add(name);
		},
		hasSwitch: (name: string) => switches.has(name),
	};
}

beforeEach(() => {
	previousHome = process.env[TENGEN_HOME_ENV];
});

afterEach(async () => {
	if (previousHome === undefined) delete process.env[TENGEN_HOME_ENV];
	else process.env[TENGEN_HOME_ENV] = previousHome;
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("model HTTP/3 preference", () => {
	it("disables QUIC at launch when nothing is saved", async () => {
		const http3 = await loadWithConfig(undefined);
		const commandLine = fakeCommandLine();

		http3.applyModelHttp3Preference(commandLine);

		expect(commandLine.switches.has("disable-quic")).toBe(true);
		await expect(http3.getModelHttp3Settings()).resolves.toEqual({ enabled: false, restartRequired: false });
	}, 20_000);

	it("leaves QUIC on at launch when the user enabled HTTP/3", async () => {
		const http3 = await loadWithConfig({ modelHttp3: true });
		const commandLine = fakeCommandLine();

		http3.applyModelHttp3Preference(commandLine);

		expect([...commandLine.switches]).toEqual([]);
		await expect(http3.getModelHttp3Settings()).resolves.toEqual({ enabled: true, restartRequired: false });
	});

	it("treats non-boolean saved values as off", async () => {
		const http3 = await loadWithConfig({ modelHttp3: "yes" });
		const commandLine = fakeCommandLine();

		http3.applyModelHttp3Preference(commandLine);

		expect(commandLine.switches.has("disable-quic")).toBe(true);
	});

	it("reports a pending restart after toggling, and clears it when toggled back", async () => {
		const http3 = await loadWithConfig({ projects: [], customField: "kept" });
		http3.applyModelHttp3Preference(fakeCommandLine());

		await expect(http3.setModelHttp3(true)).resolves.toEqual({ enabled: true, restartRequired: true });
		expect(await http3.readDisk()).toMatchObject({ modelHttp3: true, customField: "kept" });
		await expect(http3.getModelHttp3Settings()).resolves.toEqual({ enabled: true, restartRequired: true });

		await expect(http3.setModelHttp3(false)).resolves.toEqual({ enabled: false, restartRequired: false });
		expect(await http3.readDisk()).toMatchObject({ modelHttp3: false });
	});

	it("keeps HTTP/3 reported as off when --disable-quic was passed on the command line", async () => {
		const http3 = await loadWithConfig({ modelHttp3: true });
		const commandLine = fakeCommandLine(["disable-quic"]);

		http3.applyModelHttp3Preference(commandLine);

		expect([...commandLine.switches]).toEqual(["disable-quic"]);
		await expect(http3.getModelHttp3Settings()).resolves.toEqual({ enabled: true, restartRequired: true });
	});

	it("rejects non-boolean writes without touching the config", async () => {
		const http3 = await loadWithConfig({ modelHttp3: true });

		await expect(http3.setModelHttp3("false")).rejects.toThrow("Invalid HTTP/3 preference: false");
		expect(await http3.readDisk()).toEqual({ modelHttp3: true });
	});
});
