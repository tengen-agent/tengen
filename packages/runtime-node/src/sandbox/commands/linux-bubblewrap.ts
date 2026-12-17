import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, resolve as resolvePath } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";
import type { SandboxShellGrant } from "@tengen/runtime-core/sandbox";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";
import { findUnixExecutableOnPath, resolveLinuxBubblewrapPath } from "../executables.js";
import { getSandboxShellGrant } from "../sandbox-permissions.js";
import { existingSessionReadOnlyRoots } from "../session-read-only-roots.js";
import type { NodeSandboxEnvironment, NodeSandboxShell } from "./contracts.js";
import { resolveGitGlobalConfig } from "./git-config.js";
import {
	appendPathEntryIfMissing,
	buildSandboxToolchainEnv,
	type ResolvedHostToolchain,
	resolveHostToolchain,
	SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
} from "./toolchain-env.js";

const LINUX_ENV_WHITELIST = [
	"PATH",
	"LANG",
	"LC_ALL",
	"TERM",
	...SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
	"TENGEN_HOME",
	"TENGEN_ACTION_RPC_ENDPOINT_FILE",
	"TENGEN_DESKTOP_EXE",
	"TENGEN_CLI_APP_PATH",
] as const;
const SANDBOX_HOME = "/tmp/tengen-home";
const SANDBOX_XDG_ROOT = "/tmp/tengen-xdg";
const SANDBOX_NPM_CACHE = "/tmp/tengen-npm-cache";
const SANDBOX_MISE_CACHE = "/tmp/tengen-mise-cache";
const SANDBOX_MISE_STATE = "/tmp/tengen-mise-state";
const SANDBOX_BIN_DIR = "/tengen-bin";
const STANDARD_READ_ONLY_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"] as const;

export interface LinuxBubblewrapCommandOptions {
	readonly bubblewrapPath?: string;
	readonly resolveShell: () => NodeSandboxShell;
	/** 只读挂载进沙箱的目录（当前会话的产物目录）；home 默认不挂载，它们本来不可见。 */
	readonly readOnlyRoots?: readonly string[];
}

export interface BuildLinuxSandboxArgsOptions {
	readonly homeDir?: string;
	readonly toolchain?: ResolvedHostToolchain;
	readonly gitGlobalConfig?: string;
	readonly fileExists?: (path: string) => boolean;
	readonly realpath?: (path: string) => string;
	readonly readOnlyRoots?: readonly string[];
}

function killProcessGroup(pid: number): void {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process already exited.
		}
	}
}

function resolveLinuxShellCommand(resolveShell: () => NodeSandboxShell): NodeSandboxShell {
	const shell = resolveShell();
	const executable = isAbsolute(shell.executable) ? shell.executable : findUnixExecutableOnPath(shell.executable);
	if (!executable) throw new Error(`Linux sandbox shell not found on PATH: ${shell.executable}`);
	return { executable, args: shell.args };
}

function ensureShellIsWithinMountedRoots(shellPath: string): void {
	const normalizedShellPath = posix.resolve(shellPath);
	const allowed = STANDARD_READ_ONLY_ROOTS.some((root) => {
		const normalizedRoot = posix.resolve(root);
		return normalizedShellPath === normalizedRoot || normalizedShellPath.startsWith(`${normalizedRoot}/`);
	});
	if (!allowed) {
		throw new Error(
			`Linux sandbox cannot run shell outside standard system roots: ${normalizedShellPath}` +
				"\nConfigure shellPath to a binary under /usr, /bin, /sbin, /lib, /lib64, or /etc.",
		);
	}
}

function appendParentDirs(args: string[], targetPath: string, createdDirs: Set<string>): void {
	const segments = posix.resolve(targetPath).split("/").filter(Boolean);
	let current = "";
	for (let index = 0; index < segments.length - 1; index++) {
		current += `/${segments[index]}`;
		if (createdDirs.has(current)) continue;
		args.push("--dir", current);
		createdDirs.add(current);
	}
}

function isUnderStandardReadOnlyRoot(path: string): boolean {
	const normalizedPath = posix.resolve(path);
	return STANDARD_READ_ONLY_ROOTS.some((root) => {
		const normalizedRoot = posix.resolve(root);
		return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
	});
}

function existingDir(path: string | undefined, fileExists: (path: string) => boolean): string | undefined {
	if (!path?.trim()) return undefined;
	const normalized = posix.resolve(path);
	return fileExists(normalized) && !isUnderStandardReadOnlyRoot(normalized) ? normalized : undefined;
}

function existingFile(path: string | undefined, fileExists: (path: string) => boolean): string | undefined {
	if (!path?.trim()) return undefined;
	const normalized = posix.resolve(path);
	return fileExists(normalized) && !isUnderStandardReadOnlyRoot(normalized) ? normalized : undefined;
}

function collectPathDirs(env: NodeSandboxEnvironment | undefined, fileExists: (path: string) => boolean): string[] {
	const pathValue = env?.PATH ?? process.env.PATH;
	if (!pathValue) return [];
	return pathValue
		.split(":")
		.map((entry) => existingDir(entry, fileExists))
		.filter((path): path is string => path !== undefined);
}

function collectEnvReadOnlyMounts(
	env: NodeSandboxEnvironment | undefined,
	fileExists: (path: string) => boolean,
	gitGlobalConfig: string | undefined,
): {
	readonly dirs: string[];
	readonly files: string[];
} {
	const dirs = [
		existingDir(env?.npm_config_prefix ?? process.env.npm_config_prefix, fileExists),
		existingDir(env?.NPM_CONFIG_PREFIX ?? process.env.NPM_CONFIG_PREFIX, fileExists),
		existingDir(env?.npm_config_cache ?? process.env.npm_config_cache, fileExists),
		existingDir(env?.NPM_CONFIG_CACHE ?? process.env.NPM_CONFIG_CACHE, fileExists),
		existingDir(env?.PIP_CACHE_DIR ?? process.env.PIP_CACHE_DIR, fileExists),
	].filter((path): path is string => path !== undefined);
	const tengenHome = env?.TENGEN_HOME ?? process.env.TENGEN_HOME;
	const endpointFile =
		env?.TENGEN_ACTION_RPC_ENDPOINT_FILE ??
		process.env.TENGEN_ACTION_RPC_ENDPOINT_FILE ??
		(tengenHome ? posix.join(tengenHome, "action-server.json") : undefined);
	const files = [
		env?.npm_config_userconfig ?? process.env.npm_config_userconfig,
		env?.NPM_CONFIG_USERCONFIG ?? process.env.NPM_CONFIG_USERCONFIG,
		env?.PIP_CONFIG_FILE ?? process.env.PIP_CONFIG_FILE,
		endpointFile,
		gitGlobalConfig,
	]
		.map((entry) => existingFile(entry, fileExists))
		.filter((path): path is string => path !== undefined);
	return { dirs, files };
}

function readConfiguredTengenPaths(env: NodeSandboxEnvironment | undefined): {
	readonly tengenAppPath?: string;
	readonly tengenCliAppPath?: string;
} {
	const configPath = join(env?.TENGEN_HOME ?? getTengenHomePath(), "desktop-config.json");
	try {
		const parsed = JSON.parse(readFileSync(configPath, "utf-8")) as {
			tengenAppPath?: unknown;
			tengenCliAppPath?: unknown;
		};
		return {
			tengenAppPath: typeof parsed.tengenAppPath === "string" ? parsed.tengenAppPath : undefined,
			tengenCliAppPath: typeof parsed.tengenCliAppPath === "string" ? parsed.tengenCliAppPath : undefined,
		};
	} catch {
		return {};
	}
}

function resolveTengenDesktopExe(
	env: NodeSandboxEnvironment | undefined,
	fileExists: (path: string) => boolean,
): string | undefined {
	return existingFile(
		env?.TENGEN_DESKTOP_EXE ?? process.env.TENGEN_DESKTOP_EXE ?? readConfiguredTengenPaths(env).tengenAppPath,
		fileExists,
	);
}

function resolveTengenCliAppPath(
	env: NodeSandboxEnvironment | undefined,
	fileExists: (path: string) => boolean,
): string | undefined {
	return existingFile(
		env?.TENGEN_CLI_APP_PATH ?? process.env.TENGEN_CLI_APP_PATH ?? readConfiguredTengenPaths(env).tengenCliAppPath,
		fileExists,
	);
}

function createTengenCliShim(
	env: NodeSandboxEnvironment | undefined,
): { readonly hostDir: string; readonly hostPath: string } | undefined {
	const tengenCliAppPath = resolveTengenCliAppPath(env, existsSync);
	if (!tengenCliAppPath) return undefined;
	const hostDir = mkdtempSync(join(tmpdir(), "tengen-linux-sandbox-bin-"));
	const hostPath = join(hostDir, "tengen");
	try {
		writeFileSync(hostPath, ["#!/usr/bin/env sh", `exec "${tengenCliAppPath}" "$@"`, ""].join("\n"), "utf8");
		chmodSync(hostPath, 0o755);
		return { hostDir, hostPath };
	} catch (error) {
		removeShim(hostDir);
		throw error;
	}
}

function removeShim(hostDir: string) {
	try {
		rmSync(hostDir, { recursive: true, force: true });
	} catch (error) {
		console.warn("Failed to remove sandbox temporary directory.", error);
	}
}

export function buildLinuxSandboxArgs(
	command: string,
	cwd: string,
	shell: NodeSandboxShell,
	env: NodeSandboxEnvironment | undefined,
	grant: SandboxShellGrant | undefined,
	tengenCliShimPath: string | undefined,
	options?: BuildLinuxSandboxArgsOptions,
): string[] {
	const fileExists = options?.fileExists ?? existsSync;
	const baseEnv = env ?? process.env;
	const gitGlobalConfig = options?.gitGlobalConfig ?? resolveGitGlobalConfig();
	const toolchain =
		options?.toolchain ??
		resolveHostToolchain({
			platform: "linux",
			env: baseEnv,
			cwd,
			homeDir: options?.homeDir,
			fileExists,
			realpath: options?.realpath,
		});

	const args: string[] = ["--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts"];
	const createdDirs = new Set<string>();
	const mountedRoots = new Set<string>();
	appendParentDirs(args, cwd, createdDirs);
	for (const root of STANDARD_READ_ONLY_ROOTS) {
		if (!fileExists(root) || mountedRoots.has(root)) continue;
		args.push("--ro-bind", root, root);
		mountedRoots.add(root);
	}
	const readOnlyMounts = collectEnvReadOnlyMounts(env, fileExists, gitGlobalConfig);
	const toolchainReadDirs = toolchain.readRoots
		.map((root) => existingDir(root, fileExists))
		.filter((root): root is string => root !== undefined);
	const tengenDesktopExe = resolveTengenDesktopExe(env, fileExists);
	const tengenCliAppPath = resolveTengenCliAppPath(env, fileExists);
	const tengenDesktopExeDir = tengenDesktopExe ? posix.resolve(tengenDesktopExe, "..") : undefined;
	const tengenCliAppDir = tengenCliAppPath ? posix.resolve(tengenCliAppPath, "..") : undefined;
	for (const root of Array.from(
		new Set([...collectPathDirs(env, fileExists), ...readOnlyMounts.dirs, ...toolchainReadDirs]),
	)) {
		if (mountedRoots.has(root)) continue;
		appendParentDirs(args, root, createdDirs);
		args.push("--ro-bind", root, root);
		mountedRoots.add(root);
	}
	for (const file of Array.from(new Set(readOnlyMounts.files))) {
		if (mountedRoots.has(file)) continue;
		appendParentDirs(args, file, createdDirs);
		args.push("--ro-bind", file, file);
		mountedRoots.add(file);
	}
	args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
	appendParentDirs(args, cwd, new Set());
	args.push("--bind", cwd, cwd);
	for (const root of [tengenDesktopExeDir, tengenCliAppDir]) {
		if (!root || mountedRoots.has(root)) continue;
		appendParentDirs(args, root, createdDirs);
		args.push("--ro-bind", root, root);
		mountedRoots.add(root);
	}
	for (const root of options?.readOnlyRoots ?? []) {
		const normalizedRoot = posix.resolve(root);
		if (!fileExists(normalizedRoot) || mountedRoots.has(normalizedRoot)) continue;
		appendParentDirs(args, normalizedRoot, createdDirs);
		args.push("--ro-bind", normalizedRoot, normalizedRoot);
		mountedRoots.add(normalizedRoot);
	}
	if (tengenCliShimPath)
		args.push("--dir", SANDBOX_BIN_DIR, "--ro-bind", tengenCliShimPath, `${SANDBOX_BIN_DIR}/tengen`);
	for (const root of grant?.allowWriteRoots ?? []) {
		const normalizedRoot = posix.resolve(root);
		if (!fileExists(normalizedRoot) || mountedRoots.has(normalizedRoot)) continue;
		appendParentDirs(args, normalizedRoot, createdDirs);
		args.push("--bind", normalizedRoot, normalizedRoot);
		mountedRoots.add(normalizedRoot);
	}
	// 所有位于 /tmp tmpfs 下的隔离目录与 trusted-configs 只读绑定必须在 --tmpfs /tmp 之后声明。
	args.push(
		"--dir",
		SANDBOX_HOME,
		"--dir",
		SANDBOX_XDG_ROOT,
		"--dir",
		`${SANDBOX_XDG_ROOT}/config`,
		"--dir",
		`${SANDBOX_XDG_ROOT}/data`,
		"--dir",
		`${SANDBOX_XDG_ROOT}/cache`,
		"--dir",
		`${SANDBOX_XDG_ROOT}/state`,
		"--dir",
		SANDBOX_NPM_CACHE,
	);
	if (toolchain.mise) {
		args.push("--dir", SANDBOX_MISE_CACHE, "--dir", SANDBOX_MISE_STATE);
		if (toolchain.mise.trustedConfigsDir && fileExists(toolchain.mise.trustedConfigsDir)) {
			args.push("--ro-bind", toolchain.mise.trustedConfigsDir, `${SANDBOX_MISE_STATE}/trusted-configs`);
		}
	}

	const withTengenPath = tengenCliShimPath
		? [SANDBOX_BIN_DIR, baseEnv.PATH].filter((value): value is string => Boolean(value)).join(":")
		: baseEnv.PATH;
	const pathValue = toolchain.mise?.shimsDirExists
		? appendPathEntryIfMissing(withTengenPath, toolchain.mise.shimsDir, "linux")
		: withTengenPath;

	const envMap = new Map<string, string>();
	for (const key of LINUX_ENV_WHITELIST) {
		const value =
			key === "PATH"
				? pathValue
				: key === "TENGEN_DESKTOP_EXE"
					? tengenDesktopExe
					: key === "TENGEN_CLI_APP_PATH"
						? tengenCliAppPath
						: baseEnv[key];
		if (typeof value === "string" && value.length > 0) envMap.set(key, value);
	}
	if (gitGlobalConfig) envMap.set("GIT_CONFIG_GLOBAL", gitGlobalConfig);
	envMap.set("HOME", SANDBOX_HOME);
	envMap.set("TMPDIR", "/tmp");
	envMap.set("PWD", cwd);
	envMap.set("XDG_CONFIG_HOME", `${SANDBOX_XDG_ROOT}/config`);
	envMap.set("XDG_DATA_HOME", `${SANDBOX_XDG_ROOT}/data`);
	envMap.set("XDG_CACHE_HOME", `${SANDBOX_XDG_ROOT}/cache`);
	envMap.set("XDG_STATE_HOME", `${SANDBOX_XDG_ROOT}/state`);

	const toolchainEnv = buildSandboxToolchainEnv({
		platform: "linux",
		baseEnv,
		toolchain,
		allowNetwork: false,
		npmCacheDir: SANDBOX_NPM_CACHE,
		miseCacheDir: SANDBOX_MISE_CACHE,
		miseStateDir: SANDBOX_MISE_STATE,
	});
	for (const [key, value] of Object.entries(toolchainEnv)) {
		envMap.set(key, value);
	}

	args.push("--clearenv");
	for (const [key, value] of envMap.entries()) {
		args.push("--setenv", key, value);
	}
	args.push("--chdir", cwd, "--", shell.executable, ...shell.args, command);
	return args;
}

export function createLinuxBubblewrapCommandOperations(
	options: LinuxBubblewrapCommandOptions,
): ForegroundCommandOperations {
	const bubblewrapPath = resolveLinuxBubblewrapPath(options.bubblewrapPath);
	const shell = resolveLinuxShellCommand(options.resolveShell);
	ensureShellIsWithinMountedRoots(shell.executable);
	return {
		async exec(command, cwd, { onData, signal, timeout, env, beforeSpawn }) {
			signal?.throwIfAborted();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			const readOnlyRoots = existingSessionReadOnlyRoots(options.readOnlyRoots);
			const tengenCliShim = createTengenCliShim(env);
			try {
				const args = buildLinuxSandboxArgs(
					command,
					resolvePath(cwd),
					shell,
					env,
					getSandboxShellGrant(cwd),
					tengenCliShim?.hostPath,
					{ readOnlyRoots },
				);
				return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
					signal?.throwIfAborted();
					beforeSpawn?.();
					signal?.throwIfAborted();
					const child = spawn(bubblewrapPath, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
					let timedOut = false;
					let timeoutHandle: NodeJS.Timeout | undefined;
					if (typeof timeout === "number" && timeout > 0) {
						timeoutHandle = setTimeout(() => {
							timedOut = true;
							if (child.pid) killProcessGroup(child.pid);
						}, timeout * 1000);
					}
					child.stdout?.on("data", onData);
					child.stderr?.on("data", onData);
					const onAbort = () => {
						if (child.pid) killProcessGroup(child.pid);
					};
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
					const cleanup = () => {
						if (timeoutHandle) clearTimeout(timeoutHandle);
						signal?.removeEventListener("abort", onAbort);
					};
					child.on("error", (error) => {
						cleanup();
						reject(error);
					});
					child.on("close", (code) => {
						cleanup();
						if (signal?.aborted) return reject(new Error("aborted"));
						if (timedOut) return reject(new Error(`timeout:${timeout}`));
						resolve({ exitCode: code });
					});
				});
			} finally {
				if (tengenCliShim) removeShim(tengenCliShim.hostDir);
			}
		},
	};
}
