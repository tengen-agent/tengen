import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RuntimeManager } from "./manager.js";
import { binDirsFor, executablePathFor, runtimesDir } from "./paths.js";
import type { RuntimeCandidate } from "./runtime-selection.js";
import type { GitToolStatus, RuntimeType } from "./types.js";

vi.mock("../logger.js", () => ({ getAppLogger: () => ({ warn: vi.fn() }) }));

function setup() {
	const localNode = { path: join(process.cwd(), "local", "node"), version: "22.20.0" };
	const oldNode = { path: join(process.cwd(), "old", "node"), version: "18.5.0" };
	const privateNode = { path: executablePathFor("node", "22.21.0"), version: "22.21.0" };
	const oldShim = join(runtimesDir(), ".npm-global");
	const systemPath = join(process.cwd(), "local");
	const env: NodeJS.ProcessEnv = {
		PATH: [oldShim, systemPath].join(delimiter),
		npm_config_registry: "https://example.test/",
	};
	const system: RuntimeCandidate[] = [];
	const managed: RuntimeCandidate[] = [];
	const gitStatus: GitToolStatus = { available: true, source: "system", install: { kind: "manual" } };
	const install = vi.fn(async (type: RuntimeType) => {
		if (type === "node") managed.push(privateNode);
	});
	const manager = new RuntimeManager({
		env,
		probeSystem: async (type) => (type === "node" ? [...system] : []),
		probeManaged: async (type) => (type === "node" ? [...managed] : []),
		install,
		remove: async (type) => {
			if (type === "node") managed.length = 0;
		},
		git: {
			detect: () => gitStatus,
			getStatus: () => gitStatus,
			install: async () => gitStatus,
			applyEnv: () => undefined,
			shouldBlockGitCommand: () => false,
		},
	});
	return { manager, system, managed, install, env, localNode, oldNode, privateNode, systemPath };
}

describe("Desktop runtime lifecycle", () => {
	it("prefers local Node, falls back when it becomes incompatible, and restores the local source after redetection", async () => {
		const { manager, system, managed, env, localNode, oldNode, privateNode, systemPath } = setup();
		system.push(localNode);
		managed.push(privateNode);
		await expect(manager.getStatus()).resolves.toMatchObject({
			node: { activeSource: "system", executablePath: localNode.path, managedVersion: privateNode.version },
		});
		expect(env.PATH).toBe(systemPath);
		system.splice(0, 1, oldNode);
		await expect(manager.redetect()).resolves.toMatchObject({
			node: { activeSource: "managed", system: { compatible: false } },
		});
		await expect(manager.getExecutable("node")).resolves.toBe(privateNode.path);
		expect(env.PATH?.split(delimiter)[0]).toBe(binDirsFor("node", privateNode.version)[0]);
		system.splice(0, 1, localNode);
		await expect(manager.redetect()).resolves.toMatchObject({ node: { activeSource: "system" } });
		expect(env.PATH).toBe(systemPath);
		expect(env.npm_config_registry).toBe("https://example.test/");
		expect(managed).toEqual([privateNode]);
	});

	it("starts without interpreters, enables a private runtime only after an explicit install, and removes only the private source", async () => {
		const { manager, system, localNode, privateNode } = setup();
		await expect(manager.getStatus()).resolves.toMatchObject({ node: { ready: false }, python: { ready: false } });
		await expect(manager.getExecutable("node")).rejects.toThrow("Environment settings");
		await expect(manager.reinstall("node")).resolves.toMatchObject({
			activeSource: "managed",
			executablePath: privateNode.path,
		});
		system.push(localNode);
		await expect(manager.uninstall("node")).resolves.toMatchObject({
			activeSource: "system",
			executablePath: localNode.path,
		});
		await expect(manager.getStatus()).resolves.toMatchObject({
			node: { managedVersion: undefined },
			git: { available: true },
		});
	});

	it("keeps the existing private version when a repair fails", async () => {
		const { manager, managed, privateNode, install } = setup();
		managed.push(privateNode);
		install.mockRejectedValueOnce(new Error("SHA-256 mismatch"));
		await expect(manager.reinstall("node")).rejects.toThrow("SHA-256 mismatch");
		await expect(manager.getExecutable("node")).resolves.toBe(privateNode.path);
	});

	it("does not begin a cancelled download while waiting for the initial detection", async () => {
		const { manager } = setup();
		const task = manager.reinstall("node");
		manager.cancelInstall("node");
		await expect(task).rejects.toMatchObject({ name: "AbortError" });
		await expect(manager.getStatus()).resolves.toMatchObject({ node: { ready: false, managedVersion: undefined } });
	});
});
