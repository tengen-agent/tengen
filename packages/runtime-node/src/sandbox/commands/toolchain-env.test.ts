import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildLinuxSandboxArgs } from "./linux-bubblewrap.js";
import { buildMacosSandboxEnv } from "./macos-seatbelt.js";
import { prepareSandboxToolchainState, resolveHostToolchain } from "./toolchain-env.js";
import { buildWindowsSandboxEnvArgs } from "./windows-host.js";
import { buildWindowsSandboxPolicy } from "./windows-policy.js";

function parseEnvArgs(args: readonly string[]): Record<string, string> {
	const result: Record<string, string> = {};
	for (let index = 0; index < args.length; index++) {
		if (args[index] === "--env" && index + 1 < args.length) {
			const pair = args[index + 1];
			const eq = pair.indexOf("=");
			if (eq > 0) result[pair.slice(0, eq)] = pair.slice(eq + 1);
			index++;
		} else if (args[index] === "--setenv" && index + 2 < args.length) {
			result[args[index + 1]] = args[index + 2];
			index += 2;
		}
	}
	return result;
}

describe("Sandbox toolchain environment (mise / npm / pnpm)", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("snapshots mise non-local configs, trusted-configs, and git config into tempRoot while excluding *.local.toml", async () => {
		const root = await mkdtemp(join(tmpdir(), "tengen-toolchain-stage-"));
		tempDirs.push(root);
		const hostHome = join(root, "host-home");
		const hostPlatform = process.platform === "win32" ? "win32" : "linux";
		const miseConfigDir = join(hostHome, ".config", "mise");
		const miseConfD = join(miseConfigDir, "conf.d");
		const miseTrustedDir = join(hostHome, ".local", "state", "mise", "trusted-configs");
		const miseDataDir =
			hostPlatform === "win32"
				? join(hostHome, "AppData", "Local", "mise")
				: join(hostHome, ".local", "share", "mise");
		const miseInstallsDir = join(miseDataDir, "installs");
		const miseShimsDir = join(miseDataDir, "shims");
		const tempRoot = join(root, "sandbox-temp");
		await Promise.all([
			mkdir(miseConfD, { recursive: true }),
			mkdir(miseTrustedDir, { recursive: true }),
			mkdir(miseInstallsDir, { recursive: true }),
			mkdir(miseShimsDir, { recursive: true }),
			mkdir(tempRoot, { recursive: true }),
		]);
		await writeFile(join(miseConfigDir, "config.toml"), '[tools]\nnode = "latest"\n', "utf8");
		await writeFile(join(miseConfigDir, "settings.toml"), "experimental = false\n", "utf8");
		await writeFile(join(miseConfigDir, "config.local.toml"), '[env]\nSECRET = "do-not-copy"\n', "utf8");
		await writeFile(join(miseConfD, "extra.toml"), '[tools]\npnpm = "latest"\n', "utf8");
		await writeFile(join(miseTrustedDir, "project-hash-123"), "", "utf8");
		const hostGitConfig = join(hostHome, ".gitconfig");
		await writeFile(hostGitConfig, "[user]\n\tname = Sandbox Tester\n", "utf8");

		const toolchain = resolveHostToolchain({
			platform: hostPlatform,
			homeDir: hostHome,
			env:
				hostPlatform === "win32"
					? {
							USERPROFILE: hostHome,
							LOCALAPPDATA: join(hostHome, "AppData", "Local"),
							PATH: miseShimsDir,
						}
					: {
							HOME: hostHome,
							XDG_DATA_HOME: join(hostHome, ".local", "share"),
							PATH: miseShimsDir,
						},
		});

		const prepared = await prepareSandboxToolchainState({
			platform: "win32",
			tempRoot,
			toolchain,
			gitGlobalConfigSource: hostGitConfig,
			snapshotMiseConfig: true,
			snapshotGitConfig: true,
		});

		expect(prepared.miseConfigDir).toBe(join(tempRoot, "mise-config"));
		expect(prepared.miseStateDir).toBe(join(tempRoot, "mise-state"));
		expect(prepared.miseCacheDir).toBe(join(tempRoot, "mise-cache"));
		expect(prepared.gitGlobalConfigFile).toBe(join(tempRoot, "git", "config"));
		expect(await readFile(join(tempRoot, "mise-config", "config.toml"), "utf8")).toContain('node = "latest"');
		expect(await readFile(join(tempRoot, "mise-config", "settings.toml"), "utf8")).toContain("experimental = false");
		expect(await readFile(join(tempRoot, "mise-config", "conf.d", "extra.toml"), "utf8")).toContain(
			'pnpm = "latest"',
		);
		expect(existsSync(join(tempRoot, "mise-config", "config.local.toml"))).toBe(false);
		expect(existsSync(join(tempRoot, "mise-state", "trusted-configs", "project-hash-123"))).toBe(true);
		expect(await readFile(join(tempRoot, "git", "config"), "utf8")).toContain("Sandbox Tester");
		expect(existsSync(join(tempRoot, "appdata", "roaming"))).toBe(true);
		expect(existsSync(join(tempRoot, "appdata", "local"))).toBe(true);
		expect(existsSync(join(tempRoot, "npm-cache"))).toBe(true);

		const envMap = parseEnvArgs(
			buildWindowsSandboxEnvArgs(
				{
					USERPROFILE: hostHome,
					APPDATA: join(hostHome, "AppData", "Roaming"),
					LOCALAPPDATA: join(hostHome, "AppData", "Local"),
					PATH: miseShimsDir,
					SECRET_TOKEN: "must-not-leak",
				},
				tempRoot,
				undefined,
				{ toolchain, prepared, allowNetwork: false },
			),
		);
		expect(envMap.USERPROFILE).toBe(join(tempRoot, "home"));
		expect(envMap.APPDATA).toBe(join(tempRoot, "appdata", "roaming"));
		expect(envMap.LOCALAPPDATA).toBe(join(tempRoot, "appdata", "local"));
		expect(envMap.MISE_CONFIG_DIR).toBe(join(tempRoot, "mise-config"));
		expect(envMap.MISE_DATA_DIR).toBe(miseDataDir);
		expect(envMap.MISE_INSTALLS_DIR).toBe(miseInstallsDir);
		expect(envMap.MISE_SHIMS_DIR).toBe(miseShimsDir);
		expect(envMap.MISE_TRUSTED_CONFIG_PATHS).toContain(join(tempRoot, "mise-config"));
		expect(envMap.GIT_CONFIG_GLOBAL).toBe(join(tempRoot, "git", "config"));
		expect(envMap.npm_config_cache).toBe(join(tempRoot, "npm-cache"));
		expect(envMap.npm_config_update_notifier).toBe("false");
		expect(envMap.npm_config_manage_package_manager_versions).toBe("false");
		expect(envMap.SECRET_TOKEN).toBeUndefined();
	});

	it("expands Windows mise Junction realpaths and grants read-only access to pnpm home and drive-root pnpm store", () => {
		const cwd = "D:\\Projects\\app";
		const tempRoot = resolve("C:/temp/sandbox");
		const homeDir = "C:\\Users\\xiao";
		const miseJunction = "C:\\mise";
		const miseRealInstalls = "C:\\Users\\xiao\\AppData\\Local\\mise\\installs";
		const miseShims = "C:\\Users\\xiao\\AppData\\Local\\mise\\shims";
		const miseConfig = "C:\\Users\\xiao\\.config\\mise";
		const miseBinDir = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin";
		const pnpmHome = "C:\\Users\\xiao\\AppData\\Local\\pnpm";
		const drivePnpmStore = "D:\\.pnpm-store";
		const localPnpmStore = "C:\\Users\\xiao\\AppData\\Local\\pnpm\\store";
		const existingPaths = new Set([
			miseJunction,
			miseRealInstalls,
			miseShims,
			miseConfig,
			miseBinDir,
			`${miseBinDir}\\mise.exe`,
			"C:\\Users\\xiao\\scoop\\apps\\mise",
			"C:\\Users\\xiao\\scoop\\apps",
			"C:\\Users\\xiao\\scoop\\shims",
			pnpmHome,
			drivePnpmStore,
			localPnpmStore,
		]);
		const realpathMap = new Map<string, string>([[miseJunction, miseRealInstalls]]);
		const fileExists = (path: string) => existingPaths.has(path);
		const realpath = (path: string) => realpathMap.get(path) ?? path;

		const hostEnv = {
			SystemRoot: "C:\\Windows",
			USERPROFILE: homeDir,
			APPDATA: "C:\\Users\\xiao\\AppData\\Roaming",
			LOCALAPPDATA: "C:\\Users\\xiao\\AppData\\Local",
			MISE_INSTALLS_DIR: miseJunction,
			// 仅包含 mise 可执行目录（模拟用户仅用 mise activate，未把 shims 加进 PATH）。
			Path: miseBinDir,
		};

		const policy = buildWindowsSandboxPolicy({
			cwd,
			tempRoot,
			shellCommandPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
			homeDir,
			env: hostEnv,
			fileExists,
			realpath,
		});

		expect(policy.allowReadRoots).toEqual(
			expect.arrayContaining([
				resolve(miseJunction),
				resolve(miseRealInstalls),
				resolve(miseShims),
				resolve(miseConfig),
				resolve(pnpmHome),
				resolve(drivePnpmStore),
				resolve(localPnpmStore),
			]),
		);
		expect(policy.allowWriteRoots).not.toContain(resolve(miseJunction));
		expect(policy.allowWriteRoots).not.toContain(resolve(miseRealInstalls));
		expect(policy.allowWriteRoots).not.toContain(resolve(pnpmHome));
		expect(policy.allowWriteRoots).not.toContain(resolve(drivePnpmStore));
		expect(policy.allowWriteRoots).not.toContain(resolve(localPnpmStore));

		const envMap = parseEnvArgs(
			buildWindowsSandboxEnvArgs(hostEnv, tempRoot, undefined, {
				cwd,
				homeDir,
				fileExists,
				realpath,
			}),
		);
		// 未手动设 MISE_CONFIG_DIR/MISE_DATA_DIR/MISE_SHIMS_DIR 时仍显式注入，且自动将 shims 补进 PATH。
		expect(envMap.MISE_CONFIG_DIR).toBe(miseConfig);
		expect(envMap.MISE_DATA_DIR).toBe("C:\\Users\\xiao\\AppData\\Local\\mise");
		expect(envMap.MISE_INSTALLS_DIR).toBe(miseJunction);
		expect(envMap.MISE_SHIMS_DIR).toBe(miseShims);
		expect(envMap.PATH.split(";")).toContain(miseShims);
		expect(envMap.SCOOP).toBe("C:\\Users\\xiao\\scoop");
		expect(envMap.PNPM_HOME).toBe(pnpmHome);
		expect(envMap.npm_config_store_dir).toBe(drivePnpmStore);
	});

	it("preserves explicit managed npm_config_cache without overwriting it with tempRoot fallback", () => {
		const tempRoot = resolve("C:/temp/sandbox");
		const envMap = parseEnvArgs(
			buildWindowsSandboxEnvArgs(
				{
					PATH: "C:\\Windows\\System32",
					npm_config_cache: "C:\\Users\\xiao\\.tengen\\runtimes\\.npm-cache",
					npm_config_prefix: "C:\\Users\\xiao\\.tengen\\runtimes\\.npm-global",
					npm_config_registry: "https://registry.npmmirror.com",
				},
				tempRoot,
				undefined,
				{ fileExists: () => false },
			),
		);

		expect(envMap.npm_config_cache).toBe("C:\\Users\\xiao\\.tengen\\runtimes\\.npm-cache");
		expect(envMap.npm_config_prefix).toBe("C:\\Users\\xiao\\.tengen\\runtimes\\.npm-global");
		expect(envMap.npm_config_registry).toBe("https://registry.npmmirror.com");
	});

	it("injects explicit mise, npm, and pnpm toolchain env for macOS sandbox while isolating HOME and XDG dirs", () => {
		const hostHome = "/Users/dev";
		const miseConfig = "/Users/dev/.config/mise";
		const miseData = "/Users/dev/.local/share/mise";
		const miseInstalls = "/Users/dev/.local/share/mise/installs";
		const miseShims = "/Users/dev/.local/share/mise/shims";
		const pnpmHome = "/Users/dev/Library/pnpm";
		const pnpmStore = "/Users/dev/Library/pnpm/store";
		const existingPaths = new Set([
			"/opt/homebrew/bin/mise",
			miseConfig,
			miseInstalls,
			miseShims,
			pnpmHome,
			pnpmStore,
		]);

		const sandboxEnv = buildMacosSandboxEnv(
			"/Users/dev/work/app",
			"/tmp/tengen-macos-sandbox-1",
			{
				HOME: hostHome,
				PATH: "/opt/homebrew/bin:/usr/bin:/bin",
				npm_config_registry: "https://registry.npmmirror.com",
				SECRET_TOKEN: "must-not-leak",
			},
			"/tmp/tengen-macos-sandbox-1/bin",
			undefined,
			{
				homeDir: hostHome,
				gitGlobalConfig: "/Users/dev/.gitconfig",
				fileExists: (path) => existingPaths.has(path),
				realpath: (path) => path,
			},
		);

		expect(sandboxEnv.HOME).toBe("/tmp/tengen-macos-sandbox-1/home");
		expect(sandboxEnv.XDG_CACHE_HOME).toBe("/tmp/tengen-macos-sandbox-1/xdg/cache");
		expect(sandboxEnv.MISE_CONFIG_DIR).toBe(miseConfig);
		expect(sandboxEnv.MISE_DATA_DIR).toBe(miseData);
		expect(sandboxEnv.MISE_INSTALLS_DIR).toBe(miseInstalls);
		expect(sandboxEnv.MISE_SHIMS_DIR).toBe(miseShims);
		expect(sandboxEnv.MISE_CACHE_DIR).toBe("/tmp/tengen-macos-sandbox-1/mise-cache");
		expect(sandboxEnv.MISE_STATE_DIR).toBe("/tmp/tengen-macos-sandbox-1/mise-state");
		expect(sandboxEnv.PNPM_HOME).toBe(pnpmHome);
		expect(sandboxEnv.npm_config_store_dir).toBe(pnpmStore);
		expect(sandboxEnv.npm_config_cache).toBe("/tmp/tengen-macos-sandbox-1/npm-cache");
		expect(sandboxEnv.npm_config_registry).toBe("https://registry.npmmirror.com");
		expect(sandboxEnv.npm_config_manage_package_manager_versions).toBe("false");
		expect(sandboxEnv.PATH?.split(":")).toEqual([
			"/tmp/tengen-macos-sandbox-1/bin",
			"/opt/homebrew/bin",
			"/usr/bin",
			"/bin",
			miseShims,
		]);
		expect(sandboxEnv.SECRET_TOKEN).toBeUndefined();
	});

	it("mounts mise, trusted-configs, and pnpm store read-only in Linux bubblewrap args after --tmpfs /tmp", () => {
		const hostHome = "/home/dev";
		const miseConfig = "/home/dev/.config/mise";
		const miseInstalls = "/home/dev/.local/share/mise/installs";
		const miseShims = "/home/dev/.local/share/mise/shims";
		const miseTrusted = "/home/dev/.local/state/mise/trusted-configs";
		const pnpmHome = "/home/dev/.local/share/pnpm";
		const pnpmStore = "/home/dev/.local/share/pnpm/store";
		const existingPaths = new Set([
			"/usr",
			"/bin",
			"/home/dev/.local/bin",
			"/home/dev/.local/bin/mise",
			miseConfig,
			miseInstalls,
			miseShims,
			miseTrusted,
			pnpmHome,
			pnpmStore,
		]);

		const args = buildLinuxSandboxArgs(
			"pnpm test",
			"/home/dev/work/app",
			{ executable: "/bin/sh", args: ["-c"] },
			{
				HOME: hostHome,
				PATH: "/home/dev/.local/bin:/usr/bin:/bin",
				SECRET_TOKEN: "must-not-leak",
			},
			undefined,
			undefined,
			{
				homeDir: hostHome,
				gitGlobalConfig: "",
				fileExists: (path) => existingPaths.has(path),
				realpath: (path) => path,
			},
		);

		const roBinds: Array<[string, string]> = [];
		for (let index = 0; index < args.length; index++) {
			if (args[index] === "--ro-bind" && index + 2 < args.length) {
				roBinds.push([args[index + 1], args[index + 2]]);
				index += 2;
			}
		}
		expect(roBinds).toEqual(
			expect.arrayContaining([
				[miseConfig, miseConfig],
				[miseInstalls, miseInstalls],
				[miseShims, miseShims],
				[pnpmHome, pnpmHome],
				[pnpmStore, pnpmStore],
				[miseTrusted, "/tmp/tengen-mise-state/trusted-configs"],
			]),
		);

		const tmpfsIndex = args.indexOf("--tmpfs");
		const trustedBindIndex = args.indexOf("/tmp/tengen-mise-state/trusted-configs");
		expect(tmpfsIndex).toBeGreaterThan(-1);
		expect(trustedBindIndex).toBeGreaterThan(tmpfsIndex);

		const envMap = parseEnvArgs(args);
		expect(envMap.HOME).toBe("/tmp/tengen-home");
		expect(envMap.MISE_CONFIG_DIR).toBe(miseConfig);
		expect(envMap.MISE_INSTALLS_DIR).toBe(miseInstalls);
		expect(envMap.MISE_SHIMS_DIR).toBe(miseShims);
		expect(envMap.MISE_CACHE_DIR).toBe("/tmp/tengen-mise-cache");
		expect(envMap.MISE_STATE_DIR).toBe("/tmp/tengen-mise-state");
		expect(envMap.PNPM_HOME).toBe(pnpmHome);
		expect(envMap.npm_config_store_dir).toBe(pnpmStore);
		expect(envMap.npm_config_cache).toBe("/tmp/tengen-npm-cache");
		expect(envMap.PATH.split(":")).toContain(miseShims);
		expect(envMap.SECRET_TOKEN).toBeUndefined();
	});
});
