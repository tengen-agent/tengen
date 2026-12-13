import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { getTengenConfigDirName } from "@tengen/action-rpc";
import type { SandboxShellGrant } from "@tengen/runtime-core/sandbox";
import { type ResolvedHostToolchain, resolveHostToolchain } from "./toolchain-env.js";

type HostEnvironment = Readonly<Record<string, string | undefined>>;

export interface WindowsSandboxPolicy {
	readonly allowReadRoots: string[];
	readonly allowWriteRoots: string[];
	readonly denyReadRoots: string[];
	readonly denyWriteRoots: string[];
	readonly tempRoot: string;
	readonly allowNetwork: boolean;
}

export interface WindowsSandboxPolicyOptions {
	readonly cwd: string;
	readonly shellCommandPath: string;
	readonly tempRoot: string;
	readonly grant?: SandboxShellGrant;
	readonly env?: HostEnvironment;
	readonly homeDir?: string;
	readonly fileExists?: (path: string) => boolean;
	readonly realpath?: (path: string) => string;
	readonly readTextFile?: (path: string) => string;
	readonly toolchain?: ResolvedHostToolchain;
}

function uniqueResolved(paths: readonly string[]): string[] {
	return Array.from(new Set(paths.filter((path) => path.trim().length > 0).map((path) => resolvePath(path))));
}

function optionalEnvPath(env: HostEnvironment | undefined, key: string): string | undefined {
	const value = env?.[key] ?? process.env[key];
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function optionalEnvDir(env: HostEnvironment | undefined, key: string): string | undefined {
	const value = optionalEnvPath(env, key);
	return value ? dirname(value) : undefined;
}

function compactPaths(paths: ReadonlyArray<string | undefined>): string[] {
	return paths.filter((path): path is string => typeof path === "string" && path.trim().length > 0);
}

export function getWindowsSensitiveDenyRoots(env: HostEnvironment | undefined = process.env): string[] {
	const homeDir = homedir();
	const appData = optionalEnvPath(env, "APPDATA");
	return uniqueResolved(
		compactPaths([
			join(homeDir, ".ssh"),
			join(homeDir, ".aws"),
			join(homeDir, ".gnupg"),
			join(homeDir, ".kube"),
			join(homeDir, ".docker"),
			appData ? join(appData, "gcloud") : undefined,
			appData ? join(appData, "Tengen") : undefined,
			join(homeDir, getTengenConfigDirName(), "agent"),
			join(homeDir, ".pi"),
		]),
	);
}

// Git for Windows 的入口在 bin，MSYS DLL 和命令在 usr/bin。绝不把任意自定义壳的父目录加入白名单。
function gitBashRuntimeRoots({ shellCommandPath, fileExists = existsSync }: WindowsSandboxPolicyOptions): string[] {
	if (basename(shellCommandPath).toLowerCase() !== "bash.exe") return [];
	const bin = dirname(shellCommandPath);
	if (basename(bin).toLowerCase() !== "bin") return [];
	const parent = dirname(bin);
	const root = basename(parent).toLowerCase() === "usr" ? dirname(parent) : parent;
	const runtime = join(root, "usr", "bin");
	if (dirname(root) === root || !fileExists(join(runtime, "msys-2.0.dll"))) return [];
	return [runtime, join(root, "etc"), join(root, "mingw64", "bin"), join(root, "mingw64", "libexec", "git-core")];
}

export function buildWindowsSandboxPolicy(options: WindowsSandboxPolicyOptions): WindowsSandboxPolicy {
	const systemRoot = optionalEnvPath(options.env, "SystemRoot");
	const system32Root = systemRoot ? join(systemRoot, "System32") : undefined;
	const packageManagerReadRoots = compactPaths([
		optionalEnvDir(options.env, "npm_config_userconfig"),
		optionalEnvDir(options.env, "NPM_CONFIG_USERCONFIG"),
		optionalEnvDir(options.env, "PIP_CONFIG_FILE"),
	]);
	const actionRpcReadRoots = compactPaths([
		optionalEnvPath(options.env, "TENGEN_HOME"),
		optionalEnvDir(options.env, "TENGEN_ACTION_RPC_ENDPOINT_FILE"),
		optionalEnvDir(options.env, "TENGEN_DESKTOP_EXE"),
		optionalEnvDir(options.env, "TENGEN_CLI_APP_PATH"),
	]);
	const packageManagerWriteRoots = compactPaths([
		optionalEnvPath(options.env, "npm_config_prefix"),
		optionalEnvPath(options.env, "NPM_CONFIG_PREFIX"),
		optionalEnvPath(options.env, "npm_config_cache"),
		optionalEnvPath(options.env, "NPM_CONFIG_CACHE"),
		optionalEnvPath(options.env, "PIP_CACHE_DIR"),
		optionalEnvPath(options.env, "TENGEN_MANAGED_PYTHON_SITE_PACKAGES"),
		optionalEnvPath(options.env, "TENGEN_MANAGED_PYTHON_SCRIPTS"),
	]);
	const toolchain =
		options.toolchain ??
		resolveHostToolchain({
			platform: "win32",
			env: options.env,
			cwd: options.cwd,
			homeDir: options.homeDir,
			fileExists: options.fileExists,
			realpath: options.realpath,
			readTextFile: options.readTextFile,
		});
	// Scoop、mise、pnpm home 与 pnpm store 只进 allowReadRoots，绝不进入可写目录。
	const allowReadRoots = uniqueResolved([
		options.cwd,
		options.tempRoot,
		dirname(options.shellCommandPath),
		...gitBashRuntimeRoots(options),
		system32Root ?? "",
		...packageManagerReadRoots,
		...packageManagerWriteRoots,
		...actionRpcReadRoots,
		...toolchain.readRoots,
		...(options.grant?.allowReadRoots ?? []),
	]);
	const allowWriteRoots = uniqueResolved([
		options.cwd,
		options.tempRoot,
		...packageManagerWriteRoots,
		...(options.grant?.allowWriteRoots ?? []),
	]);
	const denyRoots = getWindowsSensitiveDenyRoots(options.env);

	return {
		allowReadRoots,
		allowWriteRoots,
		denyReadRoots: denyRoots,
		denyWriteRoots: denyRoots,
		tempRoot: resolvePath(options.tempRoot),
		allowNetwork: false,
	};
}
