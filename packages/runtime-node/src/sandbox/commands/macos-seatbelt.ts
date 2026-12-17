import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, posix } from "node:path";
import { ACTION_RPC_ENDPOINT_FILE_ENV, getActionRpcEndpointFilePath, getTengenConfigDirName } from "@tengen/action-rpc";
import type { SandboxShellGrant } from "@tengen/runtime-core/sandbox";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";
import { getSandboxShellGrant } from "../sandbox-permissions.js";
import { existingSessionReadOnlyRoots } from "../session-read-only-roots.js";
import type { NodeSandboxEnvironment, NodeSandboxShell } from "./contracts.js";
import { resolveGitGlobalConfig } from "./git-config.js";
import {
	appendPathEntryIfMissing,
	buildSandboxToolchainEnv,
	type PreparedSandboxToolchain,
	prepareSandboxToolchainState,
	type ResolvedHostToolchain,
	resolveHostToolchain,
	SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
} from "./toolchain-env.js";

const MACOS_ENV_WHITELIST = [
	"PATH",
	"LANG",
	"LC_ALL",
	"TERM",
	...SANDBOX_PACKAGE_MANAGER_ENV_KEYS,
	"TENGEN_CLI_APP_PATH",
] as const;

export interface MacosSeatbeltCommandOptions {
	readonly sandboxExecPath?: string;
	readonly resolveShell: () => NodeSandboxShell;
	/** 在敏感目录拒绝规则之后只读放行的目录（当前会话的产物目录）。 */
	readonly readOnlyRoots?: readonly string[];
}

export interface BuildMacosSandboxEnvOptions {
	readonly homeDir?: string;
	readonly toolchain?: ResolvedHostToolchain;
	readonly prepared?: PreparedSandboxToolchain;
	readonly gitGlobalConfig?: string;
	readonly fileExists?: (path: string) => boolean;
	readonly realpath?: (path: string) => string;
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

function findOnPathUnix(binary: string): string | undefined {
	try {
		const result = spawnSync("which", [binary], { encoding: "utf-8", timeout: 5000 });
		if (result.status !== 0 || !result.stdout) return undefined;
		const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
		return firstMatch && existsSync(firstMatch) ? firstMatch : undefined;
	} catch {
		return undefined;
	}
}

export function resolveMacosSandboxExecPath(explicitPath?: string): string {
	const candidate = explicitPath?.trim() || process.env.TENGEN_MACOS_SANDBOX_EXEC_PATH?.trim();
	if (candidate) {
		if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
		const resolved = findOnPathUnix(candidate);
		if (resolved) return resolved;
		throw new Error(`Configured macOS sandbox-exec binary does not exist: ${candidate}`);
	}
	if (existsSync("/usr/bin/sandbox-exec")) return "/usr/bin/sandbox-exec";
	const resolved = findOnPathUnix("sandbox-exec");
	if (resolved) return resolved;
	throw new Error(
		"macOS sandbox requires sandbox-exec. Could not locate /usr/bin/sandbox-exec or sandbox-exec on PATH.",
	);
}

function resolveMacosShellCommand(resolveShell: () => NodeSandboxShell): NodeSandboxShell {
	const shell = resolveShell();
	const executable = isAbsolute(shell.executable) ? shell.executable : findOnPathUnix(shell.executable);
	if (!executable) throw new Error(`macOS sandbox shell not found on PATH: ${shell.executable}`);
	return { executable, args: shell.args };
}

function normalizeExistingPath(path: string): string {
	return realpathSync(path);
}

function buildPathFilters(kind: "subpath" | "literal", paths: readonly string[]): string {
	return paths.map((path) => `(${kind} ${JSON.stringify(path)})`).join(" ");
}

/** 沙箱里的 `tengen action` 要连的本机动作服务：只放行它的 endpoint 文件和那一个端口。 */
export interface MacosSandboxActionServer {
	readonly endpointFile: string;
	readonly port: number;
}

export function resolveMacosSandboxActionServer(
	env: NodeSandboxEnvironment | undefined,
): MacosSandboxActionServer | undefined {
	try {
		const endpointFile = realpathSync(env?.[ACTION_RPC_ENDPOINT_FILE_ENV] ?? getActionRpcEndpointFilePath());
		const { url } = JSON.parse(readFileSync(endpointFile, "utf8")) as { url?: unknown };
		if (typeof url !== "string") return undefined;
		const { hostname, port } = new URL(url);
		if (hostname !== "127.0.0.1" && hostname !== "localhost") return undefined;
		const portNumber = Number(port);
		return Number.isInteger(portNumber) && portNumber > 0 ? { endpointFile, port: portNumber } : undefined;
	} catch {
		return undefined;
	}
}

export function buildMacosSandboxProfile(
	cwd: string,
	tempRoot: string,
	grant: SandboxShellGrant | undefined,
	actionServer?: MacosSandboxActionServer,
	readOnlyRoots?: readonly string[],
): string {
	const homeDir = normalizeExistingPath(homedir());
	const realCwd = normalizeExistingPath(cwd);
	const realTempRoot = normalizeExistingPath(tempRoot);
	const sandboxHome = normalizeExistingPath(join(tempRoot, "home"));
	const sandboxTmp = normalizeExistingPath(join(tempRoot, "tmp"));
	const tempDirs = Array.from(new Set([normalizeExistingPath(tmpdir()), "/tmp", "/private/tmp"]));
	const sensitiveDenyPaths = [
		join(homeDir, ".ssh"),
		join(homeDir, ".aws"),
		join(homeDir, ".gnupg"),
		join(homeDir, ".kube"),
		join(homeDir, ".docker"),
		join(homeDir, ".config", "gcloud"),
		join(homeDir, "Library", "Keychains"),
		join(homeDir, getTengenConfigDirName()),
		join(homeDir, ".pi"),
	].filter((path) => path !== realCwd && !realCwd.startsWith(`${path}/`));
	const grantWriteRoots = (grant?.allowWriteRoots ?? []).filter((path) => existsSync(path)).map(normalizeExistingPath);
	const writablePaths = Array.from(
		new Set([realCwd, realTempRoot, sandboxHome, sandboxTmp, ...tempDirs, ...grantWriteRoots]),
	);
	const writableDeviceLiterals = ["/dev/null", "/dev/zero", "/dev/tty", "/dev/stdout", "/dev/stderr"];
	const writableDeviceSubpaths = ["/dev/fd"];
	const allowedReadRoots = existingSessionReadOnlyRoots(readOnlyRoots);
	return [
		"(version 1)",
		"(deny default)",
		"(allow process*)",
		"(allow sysctl-read)",
		"(allow file-read*)",
		`(deny file-read* ${buildPathFilters("subpath", sensitiveDenyPaths)})`,
		`(allow file-write* ${buildPathFilters("subpath", writablePaths)} ${buildPathFilters("subpath", writableDeviceSubpaths)} ${buildPathFilters("literal", writableDeviceLiterals)})`,
		`(deny file-write* ${buildPathFilters("subpath", sensitiveDenyPaths)})`,
		// seatbelt 以后写的规则为准：只重新放行读，写仍被上面的拒绝规则挡住。
		...(allowedReadRoots.length > 0 ? [`(allow file-read* ${buildPathFilters("subpath", allowedReadRoots)})`] : []),
		...(actionServer
			? [
					`(allow file-read* ${buildPathFilters("literal", [actionServer.endpointFile])})`,
					`(allow network-outbound (remote ip "localhost:${actionServer.port}"))`,
				]
			: []),
	].join("\n");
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
	await writeFile(join(shimDir, "tengen"), ["#!/usr/bin/env sh", `exec "${tengenCliAppPath}" "$@"`, ""].join("\n"), {
		encoding: "utf8",
		mode: 0o755,
	});
	return shimDir;
}

export function buildMacosSandboxEnv(
	cwd: string,
	tempRoot: string,
	env: NodeSandboxEnvironment | undefined,
	tengenShimDir: string | undefined,
	actionServer: MacosSandboxActionServer | undefined,
	options?: BuildMacosSandboxEnvOptions,
): NodeJS.ProcessEnv {
	const baseEnv = env ?? process.env;
	const toolchain =
		options?.toolchain ??
		resolveHostToolchain({
			platform: "darwin",
			env: baseEnv,
			cwd,
			homeDir: options?.homeDir,
			fileExists: options?.fileExists,
			realpath: options?.realpath,
		});
	const nextEnv: NodeJS.ProcessEnv = {};
	for (const key of MACOS_ENV_WHITELIST) {
		let value: string | undefined;
		if (key === "PATH") {
			const withTengen = tengenShimDir
				? [tengenShimDir, baseEnv.PATH].filter((item): item is string => Boolean(item)).join(":")
				: baseEnv.PATH;
			value = toolchain.mise?.shimsDirExists
				? appendPathEntryIfMissing(withTengen, toolchain.mise.shimsDir, "darwin")
				: withTengen;
		} else if (key === "TENGEN_CLI_APP_PATH") {
			value = resolveTengenCliAppPath(env);
		} else {
			value = baseEnv[key];
		}
		if (typeof value === "string" && value.length > 0) nextEnv[key] = value;
	}
	if (actionServer) nextEnv[ACTION_RPC_ENDPOINT_FILE_ENV] = actionServer.endpointFile;
	const gitGlobalConfig = options?.gitGlobalConfig ?? resolveGitGlobalConfig();
	if (gitGlobalConfig) nextEnv.GIT_CONFIG_GLOBAL = gitGlobalConfig;
	nextEnv.HOME = posix.join(tempRoot, "home");
	nextEnv.TMPDIR = posix.join(tempRoot, "tmp");
	nextEnv.PWD = cwd;
	nextEnv.XDG_CONFIG_HOME = posix.join(tempRoot, "xdg", "config");
	nextEnv.XDG_DATA_HOME = posix.join(tempRoot, "xdg", "data");
	nextEnv.XDG_CACHE_HOME = posix.join(tempRoot, "xdg", "cache");
	nextEnv.XDG_STATE_HOME = posix.join(tempRoot, "xdg", "state");

	const toolchainEnv = buildSandboxToolchainEnv({
		platform: "darwin",
		baseEnv,
		toolchain,
		allowNetwork: false,
		npmCacheDir: options?.prepared?.npmCacheDir ?? posix.join(tempRoot, "npm-cache"),
		miseCacheDir: options?.prepared?.miseCacheDir ?? posix.join(tempRoot, "mise-cache"),
		miseStateDir: options?.prepared?.miseStateDir ?? posix.join(tempRoot, "mise-state"),
		miseTrustedConfigPathsOverride: options?.prepared?.miseTrustedConfigPaths,
	});
	Object.assign(nextEnv, toolchainEnv);
	return nextEnv;
}

export function createMacosSeatbeltCommandOperations(
	options: MacosSeatbeltCommandOptions,
): ForegroundCommandOperations {
	const sandboxExecPath = options.sandboxExecPath ?? resolveMacosSandboxExecPath();
	const shell = resolveMacosShellCommand(options.resolveShell);
	return {
		async exec(command, cwd, { onData, signal, timeout, env, beforeSpawn }) {
			signal?.throwIfAborted();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			// 异步准备期间可能发生会话续接，旧命令不能借用新会话的只读根。
			const readOnlyRoots = options.readOnlyRoots?.slice();
			const tempRoot = await mkdtemp(join(tmpdir(), "tengen-macos-sandbox-"));
			try {
				const toolchain = resolveHostToolchain({ platform: "darwin", env, cwd });
				const [prepared, , tengenShimDir] = await Promise.all([
					prepareSandboxToolchainState({
						platform: "darwin",
						tempRoot,
						toolchain,
						snapshotMiseConfig: false,
						snapshotGitConfig: false,
					}),
					mkdir(join(tempRoot, "tmp"), { recursive: true }),
					createTengenCliShim(tempRoot, env),
				]);
				const profilePath = join(tempRoot, "profile.sb");
				const actionServer = tengenShimDir ? resolveMacosSandboxActionServer(env) : undefined;
				await writeFile(
					profilePath,
					buildMacosSandboxProfile(cwd, tempRoot, getSandboxShellGrant(cwd), actionServer, readOnlyRoots),
					"utf8",
				);
				const sandboxEnv = buildMacosSandboxEnv(cwd, tempRoot, env, tengenShimDir, actionServer, {
					toolchain,
					prepared,
				});
				return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
					signal?.throwIfAborted();
					beforeSpawn?.();
					signal?.throwIfAborted();
					const child = spawn(sandboxExecPath, ["-f", profilePath, shell.executable, ...shell.args, command], {
						cwd,
						detached: true,
						env: sandboxEnv,
						stdio: ["ignore", "pipe", "pipe"],
					});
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
					const cleanup = (): void => {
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
				await rm(tempRoot, { recursive: true, force: true }).catch((error: unknown) => {
					console.warn("Failed to remove sandbox temporary directory.", error);
				});
			}
		},
	};
}
