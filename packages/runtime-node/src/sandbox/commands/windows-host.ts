import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";
import { getNodeShellCommandPrefix, prependCommandPrefixes } from "../../coding/host/node-shell.js";
import { getSandboxShellGrant } from "../sandbox-permissions.js";
import type { NodeSandboxEnvironment } from "./contracts.js";
import { resolveGitGlobalConfig } from "./git-config.js";
import {
	appendPathEntryIfMissing,
	buildSandboxToolchainEnv,
	type PreparedSandboxToolchain,
	prepareSandboxToolchainState,
	type ResolvedHostToolchain,
	readSandboxEnv,
	readSandboxEnvEntry,
	resolveHostToolchain,
	SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
} from "./toolchain-env.js";
import { buildWindowsSandboxPolicy } from "./windows-policy.js";

const WINDOWS_SANDBOX_HOST_FILENAME = "tengen-windows-sandbox-host.exe";
const WINDOWS_SANDBOX_HOST_RELATIVE_DIRS = [
	"sandbox/windows",
	"sandbox/bin",
	"sandbox/windows-sandbox-cli",
	"sandbox",
] as const;
const ENV_WHITELIST = [
	"PATH",
	"PATHEXT",
	"SystemRoot",
	"COMSPEC",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"ProgramData",
	...SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
	"SCOOP",
	"SCOOP_GLOBAL",
	"TENGEN_MANAGED_PYTHON_SITE_PACKAGES",
	"TENGEN_MANAGED_PYTHON_SCRIPTS",
	"TENGEN_HOME",
	"TENGEN_ACTION_RPC_ENDPOINT_FILE",
	"TENGEN_DESKTOP_EXE",
	"TENGEN_CLI_APP_PATH",
] as const;

type WindowsSandboxBackend = "auto" | "elevated" | "unelevated";

export interface BuildWindowsSandboxEnvOptions {
	readonly cwd?: string;
	readonly homeDir?: string;
	readonly allowNetwork?: boolean;
	readonly toolchain?: ResolvedHostToolchain;
	readonly prepared?: PreparedSandboxToolchain;
	readonly fileExists?: (path: string) => boolean;
	readonly realpath?: (path: string) => string;
	readonly readTextFile?: (path: string) => string;
}

export function resolveWindowsSandboxHostPath(explicitPath?: string): string {
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const runtimeCoreRootCandidates = [
		resolvePath(moduleDir, "../.."),
		resolvePath(moduleDir, "../../../packages/runtime-core"),
		resolvePath(moduleDir, "../../../runtime-core"),
		resolvePath(moduleDir, "../../../../runtime-core"),
		resolvePath(process.cwd(), "packages/runtime-core"),
		resolvePath(process.cwd(), "../runtime-core"),
		resolvePath(process.cwd(), "runtime-core"),
	];
	const autoDetectedCandidates = runtimeCoreRootCandidates.flatMap((rootDir) =>
		WINDOWS_SANDBOX_HOST_RELATIVE_DIRS.map((relativeDir) =>
			resolvePath(rootDir, relativeDir, WINDOWS_SANDBOX_HOST_FILENAME),
		),
	);
	const candidates = [explicitPath, process.env.TENGEN_WINDOWS_SANDBOX_HOST_PATH, ...autoDetectedCandidates].filter(
		(value): value is string => typeof value === "string" && value.trim().length > 0,
	);

	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}

	const searched = candidates.map((item) => `  - ${item}`).join("\n");
	throw new Error(
		`Windows sandbox host not found. Set TENGEN_WINDOWS_SANDBOX_HOST_PATH or place ${WINDOWS_SANDBOX_HOST_FILENAME} in packages/runtime-core/sandbox/bin.` +
			`\nSearched:\n${searched}`,
	);
}

function resolveTengenCliAppPath(env: NodeSandboxEnvironment | undefined): string | undefined {
	const value = env?.TENGEN_CLI_APP_PATH ?? process.env.TENGEN_CLI_APP_PATH;
	return typeof value === "string" && value.length > 0 && existsSync(value) ? value : undefined;
}

async function createTengenCliShim(
	tempRoot: string,
	env: NodeSandboxEnvironment | undefined,
): Promise<string | undefined> {
	const tengenCliAppPath = resolveTengenCliAppPath(env);
	if (!tengenCliAppPath) return undefined;
	const shimDir = join(tempRoot, "bin");
	await mkdir(shimDir, { recursive: true });
	await copyFile(tengenCliAppPath, join(shimDir, "tengen.exe"));
	return shimDir;
}

function setCaseInsensitiveEnv(
	entries: Map<string, { readonly key: string; readonly value: string }>,
	key: string,
	value: string | undefined,
): void {
	if (typeof value !== "string" || value.length === 0) return;
	entries.set(key.toLowerCase(), { key, value });
}

export function buildWindowsSandboxEnvArgs(
	sourceEnv: NodeSandboxEnvironment | undefined,
	tempRoot: string,
	tengenShimDir: string | undefined,
	options?: BuildWindowsSandboxEnvOptions,
): string[] {
	const baseEnv = sourceEnv ?? process.env;
	const toolchain =
		options?.toolchain ??
		resolveHostToolchain({
			platform: "win32",
			env: baseEnv,
			cwd: options?.cwd,
			homeDir: options?.homeDir,
			fileExists: options?.fileExists,
			realpath: options?.realpath,
			readTextFile: options?.readTextFile,
		});

	const envEntries = new Map<string, { readonly key: string; readonly value: string }>();
	for (const key of ENV_WHITELIST) {
		if (envEntries.has(key.toLowerCase())) continue;
		const matched = readSandboxEnvEntry(baseEnv, key);
		const rawValue = matched?.value;
		let value: string | undefined;
		if (key === "PATH") {
			const withTengen = tengenShimDir
				? [tengenShimDir, rawValue].filter((item): item is string => Boolean(item)).join(";")
				: rawValue;
			value = toolchain.mise?.shimsDirExists
				? appendPathEntryIfMissing(withTengen, toolchain.mise.shimsDir, "win32")
				: withTengen;
		} else if (key === "TENGEN_CLI_APP_PATH") {
			value = resolveTengenCliAppPath(sourceEnv);
		} else {
			value = rawValue;
		}
		// PATH 使用规范键名，其余白名单键保留宿主原始大小写，避免 npm_config_* 与 NPM_CONFIG_* 互相覆盖。
		const outputKey = key === "PATH" ? "PATH" : (matched?.key ?? key);
		setCaseInsensitiveEnv(envEntries, outputKey, value);
	}

	// 将用户目录与 AppData/XDG 隔离到本次沙盒 tempRoot，避免 npm/pnpm/CLI 读写宿主 AppData 触发 EPERM。
	const sandboxHome = join(tempRoot, "home");
	setCaseInsensitiveEnv(envEntries, "USERPROFILE", sandboxHome);
	setCaseInsensitiveEnv(envEntries, "HOME", sandboxHome);
	setCaseInsensitiveEnv(envEntries, "APPDATA", join(tempRoot, "appdata", "roaming"));
	setCaseInsensitiveEnv(envEntries, "LOCALAPPDATA", join(tempRoot, "appdata", "local"));
	setCaseInsensitiveEnv(envEntries, "XDG_CONFIG_HOME", join(tempRoot, "xdg", "config"));
	setCaseInsensitiveEnv(envEntries, "XDG_DATA_HOME", join(tempRoot, "xdg", "data"));
	setCaseInsensitiveEnv(envEntries, "XDG_CACHE_HOME", join(tempRoot, "xdg", "cache"));
	setCaseInsensitiveEnv(envEntries, "XDG_STATE_HOME", join(tempRoot, "xdg", "state"));

	const toolchainEnv = buildSandboxToolchainEnv({
		platform: "win32",
		baseEnv,
		toolchain,
		allowNetwork: options?.allowNetwork ?? false,
		npmCacheDir: options?.prepared?.npmCacheDir ?? join(tempRoot, "npm-cache"),
		miseCacheDir: options?.prepared?.miseCacheDir ?? join(tempRoot, "mise-cache"),
		miseStateDir: options?.prepared?.miseStateDir ?? join(tempRoot, "mise-state"),
		miseConfigDirOverride: options?.prepared?.miseConfigDir,
		miseGlobalConfigFileOverride: options?.prepared?.miseGlobalConfigFile,
		miseTrustedConfigPathsOverride: options?.prepared?.miseTrustedConfigPaths,
	});
	for (const [key, value] of Object.entries(toolchainEnv)) {
		setCaseInsensitiveEnv(envEntries, key, value);
	}

	if (options?.prepared?.gitGlobalConfigFile && !readSandboxEnv(baseEnv, "GIT_CONFIG_GLOBAL")) {
		setCaseInsensitiveEnv(envEntries, "GIT_CONFIG_GLOBAL", options.prepared.gitGlobalConfigFile);
	}

	setCaseInsensitiveEnv(envEntries, "TEMP", tempRoot);
	setCaseInsensitiveEnv(envEntries, "TMP", tempRoot);
	setCaseInsensitiveEnv(envEntries, "TENGEN_WINDOWS_SANDBOX", "1");

	const args: string[] = ["--clear-env"];
	for (const { key, value } of envEntries.values()) {
		args.push("--env", `${key}=${value}`);
	}
	return args;
}

function resolveWindowsSandboxBackend(): WindowsSandboxBackend {
	const raw = process.env.TENGEN_WINDOWS_SANDBOX_BACKEND?.trim().toLowerCase();
	return raw === "auto" || raw === "elevated" || raw === "unelevated" ? raw : "auto";
}

/**
 * Windows sandbox intentionally uses native PowerShell / cmd instead of Git Bash:
 * tengen-windows-sandbox-host's restricted token denies MSYS2's CreateNamedPipe signal
 * pipe initialization (Win32 error 5 / STATUS_DLL_INIT_FAILED).
 */
function resolveWindowsShellCommand(): { command: string; args: string[] } {
	const findOnPath = (binary: string): string | undefined => {
		try {
			const result = spawnSync("where", [binary], { encoding: "utf-8", timeout: 5000 });
			if (result.status !== 0 || !result.stdout) return undefined;
			const candidate = result.stdout.trim().split(/\r?\n/)[0];
			return typeof candidate === "string" && candidate.length > 0 && existsSync(candidate) ? candidate : undefined;
		} catch {
			return undefined;
		}
	};

	const pwshPath = findOnPath("pwsh.exe");
	if (pwshPath) return { command: pwshPath, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] };
	const powershellPath = findOnPath("powershell.exe");
	if (powershellPath) {
		return { command: powershellPath, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] };
	}
	return { command: findOnPath("cmd.exe") ?? "cmd.exe", args: ["/d", "/s", "/c"] };
}

export function createWindowsSandboxCommandOperations(sandboxHostPath?: string): ForegroundCommandOperations {
	const resolvedSandboxHostPath = resolveWindowsSandboxHostPath(sandboxHostPath);
	return {
		exec: (command, cwd, { onData, signal, timeout, env }) =>
			new Promise<{ exitCode: number | null }>((resolve, reject) => {
				void (async () => {
					const tempRoot = await mkdtemp(join(tmpdir(), "tengen-windows-sandbox-"));
					const toolchain = resolveHostToolchain({ platform: "win32", env, cwd });
					const [prepared, tengenShimDir] = await Promise.all([
						prepareSandboxToolchainState({
							platform: "win32",
							tempRoot,
							toolchain,
							gitGlobalConfigSource: resolveGitGlobalConfig(),
							snapshotMiseConfig: true,
							snapshotGitConfig: true,
						}),
						createTengenCliShim(tempRoot, env),
					]);
					const shellCommand = resolveWindowsShellCommand();
					const policy = buildWindowsSandboxPolicy({
						cwd,
						shellCommandPath: shellCommand.command,
						tempRoot,
						grant: getSandboxShellGrant(cwd),
						env,
						toolchain,
					});
					const args = [
						"--backend",
						resolveWindowsSandboxBackend(),
						"--policy",
						"workspace-write",
						"--policy-cwd",
						cwd,
						"--cwd",
						cwd,
						"--temp-root",
						policy.tempRoot,
						"--network",
						policy.allowNetwork ? "default" : "none",
						...buildWindowsSandboxEnvArgs(env, policy.tempRoot, tengenShimDir, {
							cwd,
							allowNetwork: policy.allowNetwork,
							toolchain,
							prepared,
						}),
					];
					for (const root of policy.allowReadRoots) args.push("--read-root", root);
					for (const root of policy.allowWriteRoots) args.push("--write-root", root);
					for (const root of policy.denyReadRoots) args.push("--deny-read-path", root);
					for (const root of policy.denyWriteRoots) args.push("--deny-write-path", root);
					if (typeof timeout === "number" && timeout > 0) {
						args.push("--timeout-ms", String(Math.max(1, Math.floor(timeout * 1000))));
					}
					const resolvedCommand = prependCommandPrefixes(command, [
						getNodeShellCommandPrefix(shellCommand.command),
					]);
					args.push("--", shellCommand.command, ...shellCommand.args, resolvedCommand);
					const child = spawn(resolvedSandboxHostPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
					child.stdout?.on("data", onData);
					child.stderr?.on("data", onData);

					const cleanup = (): void => void rm(tempRoot, { recursive: true, force: true });
					const onAbort = () => child.kill();
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
					child.on("error", (error) => {
						signal?.removeEventListener("abort", onAbort);
						cleanup();
						reject(error);
					});
					child.on("close", (code) => {
						signal?.removeEventListener("abort", onAbort);
						cleanup();
						if (signal?.aborted) return reject(new Error("aborted"));
						if (code === 192 && typeof timeout === "number" && timeout > 0) {
							return reject(new Error(`timeout:${timeout}`));
						}
						resolve({ exitCode: code });
					});
				})().catch(reject);
			}),
	};
}
