import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath, win32 } from "node:path";
import { getTengenConfigDirName } from "@tengen/action-rpc";
import type { SandboxShellGrant } from "@tengen/runtime-core/sandbox";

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
	readonly readTextFile?: (path: string) => string;
}

function uniqueResolved(paths: readonly string[]): string[] {
	return Array.from(new Set(paths.filter((path) => path.trim().length > 0).map((path) => resolvePath(path))));
}

function optionalEnvPath(env: HostEnvironment | undefined, key: string): string | undefined {
	const value = env?.[key] ?? process.env[key];
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readScopedEnvIgnoreCase(env: HostEnvironment | undefined, key: string): string | undefined {
	const source = env ?? process.env;
	const target = key.toLowerCase();
	for (const [entryKey, value] of Object.entries(source)) {
		if (entryKey.toLowerCase() === target && typeof value === "string" && value.trim().length > 0) {
			return value.trim();
		}
	}
	return undefined;
}

function optionalEnvDir(env: HostEnvironment | undefined, key: string): string | undefined {
	const value = optionalEnvPath(env, key);
	return value ? dirname(value) : undefined;
}

function compactPaths(paths: ReadonlyArray<string | undefined>): string[] {
	return paths.filter((path): path is string => typeof path === "string" && path.trim().length > 0);
}

function parseScoopShimTarget(content: string): string | undefined {
	for (const line of content.split(/\r?\n/)) {
		const match = /^\s*path\s*=\s*(.+?)\s*$/i.exec(line);
		if (!match) continue;
		const raw = match[1].trim();
		const unquoted =
			(raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
				? raw.slice(1, -1).trim()
				: raw;
		if (unquoted.length > 0) return unquoted;
	}
	return undefined;
}

function extractScoopRoot(pathValue: string): string | undefined {
	const match = /^(.+[\\/]+scoop)(?:[\\/]+(?:shims|apps)(?:[\\/]|$)|$)/i.exec(pathValue);
	return match?.[1];
}

function extractScoopMiseAppRoot(pathValue: string): string | undefined {
	const match = /^(.+[\\/]+scoop[\\/]+apps[\\/]+mise)(?:[\\/]|$)/i.exec(pathValue);
	return match?.[1];
}

function dedupeWindowsPaths(paths: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const candidate of paths) {
		const key = candidate.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(candidate);
	}
	return result;
}

/**
 * 仅在宿主实际安装了 Scoop 时，收集 `scoop/shims` 与 `scoop/apps` 只读目录。
 *
 * 放行完整 `scoop/apps` 根而非仅某个子包的 `current`，避免受限令牌无法穿越
 * `apps/<pkg>/current` NTFS Junction 到同级版本目录；只进 allowReadRoots，绝不放行写权限。
 */
function resolveWindowsScoopReadRoots(options: WindowsSandboxPolicyOptions): string[] {
	const fileExists = options.fileExists ?? existsSync;
	const env = options.env;
	const scoopEnv = readScopedEnvIgnoreCase(env, "SCOOP");
	const scoopGlobalEnv = readScopedEnvIgnoreCase(env, "SCOOP_GLOBAL");
	const userProfileEnv = readScopedEnvIgnoreCase(env, "USERPROFILE");
	const programDataEnv = readScopedEnvIgnoreCase(env, "ProgramData");
	const pathValue = readScopedEnvIgnoreCase(env, "PATH") ?? "";
	const pathScoopRoots = pathValue
		.split(";")
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter((entry) => entry.length > 0)
		.map((entry) => extractScoopRoot(entry))
		.filter((root): root is string => Boolean(root));

	const scoopRoots = dedupeWindowsPaths(
		compactPaths([
			scoopEnv,
			scoopGlobalEnv,
			...pathScoopRoots,
			userProfileEnv ? win32.join(userProfileEnv, "scoop") : undefined,
			programDataEnv ? win32.join(programDataEnv, "scoop") : undefined,
			options.env === undefined ? win32.join(options.homeDir ?? homedir(), "scoop") : undefined,
		]),
	);

	const candidates = scoopRoots.flatMap((root) => [win32.join(root, "shims"), win32.join(root, "apps")]);
	return dedupeWindowsPaths(candidates).filter((candidate) => fileExists(candidate));
}

/**
 * 仅在宿主实际配置或安装了 mise 时，收集受限的只读目录。
 *
 * - 只进 allowReadRoots，绝不放行写权限，也不动敏感目录 deny 列表；
 * - 若 mise 装在 Scoop 下，放行 `scoop/apps/mise` 根而非仅 `current`，
 *   避免受限令牌无法穿越 `current` NTFS Junction 到同级版本目录。
 */
function resolveWindowsMiseReadRoots(options: WindowsSandboxPolicyOptions): string[] {
	const fileExists = options.fileExists ?? existsSync;
	const readTextFile = options.readTextFile ?? ((path) => readFileSync(path, "utf-8"));
	const homeDir = options.homeDir ?? homedir();
	const env = options.env;

	const miseInstallsEnv = readScopedEnvIgnoreCase(env, "MISE_INSTALLS_DIR");
	const miseDataEnv = readScopedEnvIgnoreCase(env, "MISE_DATA_DIR");
	const miseConfigEnv = readScopedEnvIgnoreCase(env, "MISE_CONFIG_DIR");
	const miseShimsEnv = readScopedEnvIgnoreCase(env, "MISE_SHIMS_DIR");
	const miseGlobalConfigEnv = readScopedEnvIgnoreCase(env, "MISE_GLOBAL_CONFIG_FILE");
	const localAppData = readScopedEnvIgnoreCase(env, "LOCALAPPDATA");
	const pathValue = readScopedEnvIgnoreCase(env, "PATH") ?? "";
	const pathEntries = pathValue
		.split(";")
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter((entry) => entry.length > 0);

	const extraRoots: string[] = [];
	let detectedMise = Boolean(miseInstallsEnv || miseDataEnv || miseConfigEnv || miseShimsEnv || miseGlobalConfigEnv);

	for (const entry of pathEntries) {
		const normalized = entry.replaceAll("/", "\\").toLowerCase();
		const scoopMiseRoot = extractScoopMiseAppRoot(entry);
		if (scoopMiseRoot) {
			detectedMise = true;
			extraRoots.push(scoopMiseRoot);
			continue;
		}
		if (normalized.includes("\\mise\\") || normalized.endsWith("\\mise")) {
			detectedMise = true;
			extraRoots.push(entry);
			continue;
		}
		if (normalized.endsWith("\\shims")) {
			const shimFile = win32.join(entry, "mise.shim");
			if (!fileExists(shimFile)) continue;
			detectedMise = true;
			extraRoots.push(entry);
			try {
				const rawTarget = parseScoopShimTarget(readTextFile(shimFile));
				if (rawTarget) {
					const targetPath = win32.isAbsolute(rawTarget) ? rawTarget : win32.resolve(entry, rawTarget);
					extraRoots.push(extractScoopMiseAppRoot(targetPath) ?? win32.dirname(targetPath));
				}
			} catch {
				// Ignore unreadable shim files and keep remaining roots intact.
			}
		}
	}

	if (!detectedMise) return [];

	const miseDataDir = miseDataEnv ?? (localAppData ? win32.join(localAppData, "mise") : undefined);
	const candidates = compactPaths([
		miseInstallsEnv ?? (miseDataDir ? win32.join(miseDataDir, "installs") : undefined),
		miseShimsEnv ?? (miseDataDir ? win32.join(miseDataDir, "shims") : undefined),
		miseConfigEnv ?? win32.join(homeDir, ".config", "mise"),
		miseGlobalConfigEnv ? win32.dirname(miseGlobalConfigEnv) : undefined,
		...extraRoots,
	]);

	return candidates.filter((candidate) => fileExists(candidate));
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
	const scoopReadRoots = resolveWindowsScoopReadRoots(options);
	const miseReadRoots = resolveWindowsMiseReadRoots(options);
	const allowReadRoots = uniqueResolved([
		options.cwd,
		options.tempRoot,
		dirname(options.shellCommandPath),
		system32Root ?? "",
		...packageManagerReadRoots,
		...packageManagerWriteRoots,
		...actionRpcReadRoots,
		...scoopReadRoots,
		...miseReadRoots,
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
