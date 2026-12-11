import { type Dirent, existsSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { NodeSandboxEnvironment, NodeSandboxPlatform } from "./contracts.js";

const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
const MAX_CONFIG_DEPTH = 2;

export const SANDBOX_MISE_ENV_KEYS = [
	"MISE_INSTALLS_DIR",
	"MISE_DATA_DIR",
	"MISE_CONFIG_DIR",
	"MISE_SHIMS_DIR",
	"MISE_GLOBAL_CONFIG_FILE",
	"MISE_STATE_DIR",
	"MISE_TRUSTED_CONFIG_PATHS",
] as const;

export const SANDBOX_PACKAGE_MANAGER_ENV_KEYS = [
	"npm_config_registry",
	"npm_config_prefix",
	"npm_config_cache",
	"npm_config_userconfig",
	"npm_config_store_dir",
	"NPM_CONFIG_REGISTRY",
	"NPM_CONFIG_PREFIX",
	"NPM_CONFIG_CACHE",
	"NPM_CONFIG_USERCONFIG",
	"NPM_CONFIG_STORE_DIR",
	"PNPM_HOME",
	"PNPM_STORE_DIR",
	"COREPACK_HOME",
	"PIP_INDEX_URL",
	"PIP_TRUSTED_HOST",
	"PIP_CONFIG_FILE",
	"PIP_CACHE_DIR",
] as const;

export interface ResolveHostToolchainOptions {
	readonly platform: NodeSandboxPlatform;
	readonly env?: NodeSandboxEnvironment;
	readonly cwd?: string;
	readonly homeDir?: string;
	readonly fileExists?: (path: string) => boolean;
	readonly realpath?: (path: string) => string;
	readonly readTextFile?: (path: string) => string;
}

export interface ResolvedHostMise {
	readonly configDir: string;
	readonly globalConfigFile?: string;
	readonly dataDir: string;
	readonly installsDir: string;
	readonly shimsDir: string;
	readonly shimsDirExists: boolean;
	readonly stateDir: string;
	readonly trustedConfigsDir?: string;
	readonly trustedConfigPaths?: string;
	readonly readRoots: readonly string[];
}

export interface ResolvedHostPnpm {
	readonly pnpmHome?: string;
	readonly storeDirs: readonly string[];
	readonly primaryStoreDir?: string;
	readonly readRoots: readonly string[];
}

export interface ResolvedHostToolchain {
	readonly mise?: ResolvedHostMise;
	readonly pnpm?: ResolvedHostPnpm;
	readonly corepackHome?: string;
	readonly scoopRoot?: string;
	readonly scoopReadRoots: readonly string[];
	readonly readRoots: readonly string[];
}

export interface PreparedSandboxToolchain {
	readonly miseConfigDir?: string;
	readonly miseGlobalConfigFile?: string;
	readonly miseCacheDir?: string;
	readonly miseStateDir?: string;
	readonly miseTrustedConfigPaths?: string;
	readonly npmCacheDir: string;
	readonly gitGlobalConfigFile?: string;
}

export interface SandboxToolchainEnvOptions {
	readonly platform: NodeSandboxPlatform;
	readonly baseEnv: NodeSandboxEnvironment;
	readonly toolchain: ResolvedHostToolchain;
	readonly allowNetwork?: boolean;
	readonly npmCacheDir: string;
	readonly miseCacheDir?: string;
	readonly miseStateDir?: string;
	readonly miseConfigDirOverride?: string;
	readonly miseGlobalConfigFileOverride?: string;
	readonly miseTrustedConfigPathsOverride?: string;
}

function pathApiFor(platform: NodeSandboxPlatform): typeof win32 | typeof posix {
	return platform === "win32" ? win32 : posix;
}

function pathDelimiterFor(platform: NodeSandboxPlatform): string {
	return platform === "win32" ? ";" : ":";
}

export function readSandboxEnvEntry(
	env: NodeSandboxEnvironment | undefined,
	key: string,
): { readonly key: string; readonly value: string } | undefined {
	const source = env ?? process.env;
	const target = key.toLowerCase();
	for (const [entryKey, value] of Object.entries(source)) {
		if (entryKey.toLowerCase() === target && typeof value === "string" && value.trim().length > 0) {
			return { key: entryKey, value: value.trim() };
		}
	}
	return undefined;
}

export function readSandboxEnv(env: NodeSandboxEnvironment | undefined, key: string): string | undefined {
	return readSandboxEnvEntry(env, key)?.value;
}

function compactStrings(values: ReadonlyArray<string | undefined>): string[] {
	return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

function normalizeDedupeKey(candidate: string, platform: NodeSandboxPlatform): string {
	if (platform === "win32") {
		return candidate.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
	}
	return candidate.length > 1 ? candidate.replace(/\/+$/, "") : candidate;
}

export function dedupePlatformPaths(paths: readonly string[], platform: NodeSandboxPlatform): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const candidate of paths) {
		const trimmed = candidate.trim();
		if (!trimmed) continue;
		const key = normalizeDedupeKey(trimmed, platform);
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(trimmed);
	}
	return result;
}

function expandExistingWithRealpath(
	candidates: ReadonlyArray<string | undefined>,
	platform: NodeSandboxPlatform,
	fileExists: (path: string) => boolean,
	realpath: (path: string) => string,
): string[] {
	const expanded: string[] = [];
	for (const candidate of compactStrings(candidates)) {
		if (!fileExists(candidate)) continue;
		expanded.push(candidate);
		try {
			const real = realpath(candidate);
			if (real && fileExists(real)) expanded.push(real);
		} catch {
			// 无法解析真实路径时保留原路径，不影响其余目录放行。
		}
	}
	return dedupePlatformPaths(expanded, platform);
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

function extractWindowsDriveRoot(pathValue: string): string | undefined {
	const match = /^([A-Za-z]:)[\\/]?/.exec(pathValue.trim());
	return match ? `${match[1]}\\` : undefined;
}

function resolveWindowsScoop(
	options: ResolveHostToolchainOptions,
	fileExists: (path: string) => boolean,
	realpath: (path: string) => string,
): { readonly scoopRoot?: string; readonly readRoots: readonly string[] } {
	if (options.platform !== "win32") return { readRoots: [] };
	const env = options.env;
	const scoopEnv = readSandboxEnv(env, "SCOOP");
	const scoopGlobalEnv = readSandboxEnv(env, "SCOOP_GLOBAL");
	const userProfileEnv = readSandboxEnv(env, "USERPROFILE");
	const programDataEnv = readSandboxEnv(env, "ProgramData");
	const pathValue = readSandboxEnv(env, "PATH") ?? "";
	const pathScoopRoots = pathValue
		.split(";")
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter((entry) => entry.length > 0)
		.map((entry) => extractScoopRoot(entry))
		.filter((root): root is string => Boolean(root));

	const scoopRoots = dedupePlatformPaths(
		compactStrings([
			scoopEnv,
			scoopGlobalEnv,
			...pathScoopRoots,
			userProfileEnv ? win32.join(userProfileEnv, "scoop") : undefined,
			programDataEnv ? win32.join(programDataEnv, "scoop") : undefined,
			options.env === undefined ? win32.join(options.homeDir ?? homedir(), "scoop") : undefined,
		]),
		"win32",
	);

	// 放行完整 scoop/apps 根而非仅 current，避免受限令牌无法穿越 NTFS Junction 到同级版本目录。
	const candidates = scoopRoots.flatMap((root) => [win32.join(root, "shims"), win32.join(root, "apps")]);
	const readRoots = expandExistingWithRealpath(candidates, "win32", fileExists, realpath);
	const existingPrimaryRoot = scoopRoots.find(
		(root) => fileExists(win32.join(root, "shims")) || fileExists(win32.join(root, "apps")),
	);
	return { scoopRoot: existingPrimaryRoot, readRoots };
}

function resolveHostHome(options: ResolveHostToolchainOptions): string {
	if (options.homeDir) return options.homeDir;
	if (options.platform === "win32") {
		return readSandboxEnv(options.env, "USERPROFILE") ?? readSandboxEnv(options.env, "HOME") ?? homedir();
	}
	return readSandboxEnv(options.env, "HOME") ?? homedir();
}

function resolveHostMise(
	options: ResolveHostToolchainOptions,
	fileExists: (path: string) => boolean,
	realpath: (path: string) => string,
	readTextFile: (path: string) => string,
): ResolvedHostMise | undefined {
	const { platform, env } = options;
	const pathApi = pathApiFor(platform);
	const delimiter = pathDelimiterFor(platform);
	const homeDir = resolveHostHome(options);

	const miseInstallsEnv = readSandboxEnv(env, "MISE_INSTALLS_DIR");
	const miseDataEnv = readSandboxEnv(env, "MISE_DATA_DIR");
	const miseConfigEnv = readSandboxEnv(env, "MISE_CONFIG_DIR");
	const miseShimsEnv = readSandboxEnv(env, "MISE_SHIMS_DIR");
	const miseGlobalConfigEnv = readSandboxEnv(env, "MISE_GLOBAL_CONFIG_FILE");
	const miseStateEnv = readSandboxEnv(env, "MISE_STATE_DIR");
	const miseTrustedConfigPathsEnv = readSandboxEnv(env, "MISE_TRUSTED_CONFIG_PATHS");
	const localAppData = readSandboxEnv(env, "LOCALAPPDATA");
	const xdgConfigHome = readSandboxEnv(env, "XDG_CONFIG_HOME");
	const xdgDataHome = readSandboxEnv(env, "XDG_DATA_HOME");
	const xdgStateHome = readSandboxEnv(env, "XDG_STATE_HOME");
	const pathValue = readSandboxEnv(env, "PATH") ?? "";
	const pathEntries = pathValue
		.split(delimiter)
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter((entry) => entry.length > 0);

	const extraRoots: string[] = [];
	let detectedMise = Boolean(
		miseInstallsEnv || miseDataEnv || miseConfigEnv || miseShimsEnv || miseGlobalConfigEnv || miseStateEnv,
	);
	const miseBinaryName = platform === "win32" ? "mise.exe" : "mise";

	for (const entry of pathEntries) {
		const normalized = platform === "win32" ? entry.replaceAll("/", "\\").toLowerCase() : entry;
		if (platform === "win32") {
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
				if (fileExists(shimFile)) {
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
					continue;
				}
			}
		} else if (normalized.includes("/mise/") || normalized.endsWith("/mise")) {
			detectedMise = true;
			extraRoots.push(entry);
			continue;
		}

		// 支持用户仅通过 `mise activate` 使用（PATH 里只有 mise 二进制所在目录而无 shims 目录）。
		if (fileExists(pathApi.join(entry, miseBinaryName))) {
			detectedMise = true;
			extraRoots.push(entry);
		}
	}

	if (!detectedMise) return undefined;

	const effectiveLocalAppData =
		platform === "win32" ? (localAppData ?? win32.join(homeDir, "AppData", "Local")) : undefined;
	const dataDir =
		miseDataEnv ??
		(platform === "win32"
			? win32.join(effectiveLocalAppData as string, "mise")
			: pathApi.join(xdgDataHome ?? pathApi.join(homeDir, ".local", "share"), "mise"));
	const installsDir = miseInstallsEnv ?? pathApi.join(dataDir, "installs");
	const shimsDir = miseShimsEnv ?? pathApi.join(dataDir, "shims");
	const configDir =
		miseConfigEnv ?? (xdgConfigHome ? pathApi.join(xdgConfigHome, "mise") : pathApi.join(homeDir, ".config", "mise"));
	const stateDir =
		miseStateEnv ??
		(xdgStateHome ? pathApi.join(xdgStateHome, "mise") : pathApi.join(homeDir, ".local", "state", "mise"));
	const trustedConfigsCandidate = pathApi.join(stateDir, "trusted-configs");
	const trustedConfigsDir = fileExists(trustedConfigsCandidate) ? trustedConfigsCandidate : undefined;

	// 即使显式设置了 MISE_INSTALLS_DIR（如 C:\mise Junction），也同时纳入 dataDir/installs 及其 realpath，
	// 防止版本子目录 Junction 指向默认 installs 目录时因缺少读权限而失败。
	const readRoots = expandExistingWithRealpath(
		[
			installsDir,
			pathApi.join(dataDir, "installs"),
			shimsDir,
			configDir,
			miseGlobalConfigEnv ? pathApi.dirname(miseGlobalConfigEnv) : undefined,
			...extraRoots,
		],
		platform,
		fileExists,
		realpath,
	);

	return {
		configDir,
		...(miseGlobalConfigEnv ? { globalConfigFile: miseGlobalConfigEnv } : {}),
		dataDir,
		installsDir,
		shimsDir,
		shimsDirExists: fileExists(shimsDir),
		stateDir,
		...(trustedConfigsDir ? { trustedConfigsDir } : {}),
		...(miseTrustedConfigPathsEnv ? { trustedConfigPaths: miseTrustedConfigPathsEnv } : {}),
		readRoots,
	};
}

function resolveHostPnpm(
	options: ResolveHostToolchainOptions,
	fileExists: (path: string) => boolean,
	realpath: (path: string) => string,
): ResolvedHostPnpm | undefined {
	const { platform, env, cwd } = options;
	const pnpmHomeEnv = readSandboxEnv(env, "PNPM_HOME");
	const explicitStoreDirs = compactStrings([
		readSandboxEnv(env, "npm_config_store_dir"),
		readSandboxEnv(env, "NPM_CONFIG_STORE_DIR"),
		readSandboxEnv(env, "PNPM_STORE_DIR"),
	]);

	const hasHostHomeContext =
		options.env === undefined ||
		Boolean(options.homeDir) ||
		Boolean(readSandboxEnv(env, "USERPROFILE")) ||
		Boolean(readSandboxEnv(env, "HOME")) ||
		Boolean(readSandboxEnv(env, "LOCALAPPDATA")) ||
		Boolean(readSandboxEnv(env, "XDG_DATA_HOME"));

	const homeDir = hasHostHomeContext ? resolveHostHome(options) : undefined;
	const localAppData =
		platform === "win32"
			? (readSandboxEnv(env, "LOCALAPPDATA") ?? (homeDir ? win32.join(homeDir, "AppData", "Local") : undefined))
			: undefined;
	const xdgDataHome = readSandboxEnv(env, "XDG_DATA_HOME");

	const defaultPnpmHome = (() => {
		if (!hasHostHomeContext) return undefined;
		if (platform === "win32") return localAppData ? win32.join(localAppData, "pnpm") : undefined;
		if (platform === "darwin") return homeDir ? posix.join(homeDir, "Library", "pnpm") : undefined;
		return homeDir ? posix.join(xdgDataHome ?? posix.join(homeDir, ".local", "share"), "pnpm") : undefined;
	})();

	const pnpmHome = pnpmHomeEnv ?? (defaultPnpmHome && fileExists(defaultPnpmHome) ? defaultPnpmHome : undefined);

	const defaultStoreCandidates: Array<string | undefined> = [];
	if (platform === "win32") {
		if (cwd) {
			const driveRoot = extractWindowsDriveRoot(cwd);
			if (driveRoot) defaultStoreCandidates.push(win32.join(driveRoot, ".pnpm-store"));
		}
		if (localAppData) defaultStoreCandidates.push(win32.join(localAppData, "pnpm", "store"));
		if (homeDir) defaultStoreCandidates.push(win32.join(homeDir, ".pnpm-store"));
	} else if (platform === "darwin" && homeDir) {
		defaultStoreCandidates.push(posix.join(homeDir, "Library", "pnpm", "store"));
		defaultStoreCandidates.push(posix.join(xdgDataHome ?? posix.join(homeDir, ".local", "share"), "pnpm", "store"));
	} else if (platform === "linux" && homeDir) {
		defaultStoreCandidates.push(posix.join(xdgDataHome ?? posix.join(homeDir, ".local", "share"), "pnpm", "store"));
	}

	const existingExplicitStores = explicitStoreDirs.filter((dir) => fileExists(dir));
	const existingDefaultStores = compactStrings(defaultStoreCandidates).filter((dir) => fileExists(dir));
	const storeDirs = dedupePlatformPaths([...existingExplicitStores, ...existingDefaultStores], platform);
	const readRoots = expandExistingWithRealpath([pnpmHome, ...storeDirs], platform, fileExists, realpath);

	if (!pnpmHome && storeDirs.length === 0) return undefined;
	return {
		...(pnpmHome ? { pnpmHome } : {}),
		storeDirs,
		...(storeDirs[0] ? { primaryStoreDir: storeDirs[0] } : {}),
		readRoots,
	};
}

export function resolveHostToolchain(options: ResolveHostToolchainOptions): ResolvedHostToolchain {
	const fileExists = options.fileExists ?? existsSync;
	const realpath = options.realpath ?? ((targetPath: string) => realpathSync(targetPath));
	const readTextFile = options.readTextFile ?? ((targetPath: string) => readFileSync(targetPath, "utf-8"));

	const scoop = resolveWindowsScoop(options, fileExists, realpath);
	const mise = resolveHostMise(options, fileExists, realpath, readTextFile);
	const pnpm = resolveHostPnpm(options, fileExists, realpath);
	const corepackHomeEnv = readSandboxEnv(options.env, "COREPACK_HOME");
	const corepackRoots = expandExistingWithRealpath([corepackHomeEnv], options.platform, fileExists, realpath);

	const readRoots = dedupePlatformPaths(
		[...scoop.readRoots, ...(mise?.readRoots ?? []), ...(pnpm?.readRoots ?? []), ...corepackRoots],
		options.platform,
	);

	return {
		...(mise ? { mise } : {}),
		...(pnpm ? { pnpm } : {}),
		...(corepackHomeEnv ? { corepackHome: corepackHomeEnv } : {}),
		...(scoop.scoopRoot ? { scoopRoot: scoop.scoopRoot } : {}),
		scoopReadRoots: scoop.readRoots,
		readRoots,
	};
}

export function appendPathEntryIfMissing(
	currentPath: string | undefined,
	entry: string | undefined,
	platform: NodeSandboxPlatform,
): string | undefined {
	if (!entry?.trim()) return currentPath;
	const delimiter = pathDelimiterFor(platform);
	const parts = (currentPath ?? "")
		.split(delimiter)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	const targetKey = normalizeDedupeKey(entry.replace(/^"(.*)"$/, "$1"), platform);
	const exists = parts.some((part) => normalizeDedupeKey(part.replace(/^"(.*)"$/, "$1"), platform) === targetKey);
	if (exists) return currentPath;
	return [...parts, entry].join(delimiter);
}

export function mergeDelimitedEnvPaths(
	existing: string | undefined,
	extraPaths: ReadonlyArray<string | undefined>,
	platform: NodeSandboxPlatform,
): string | undefined {
	const delimiter = pathDelimiterFor(platform);
	const existingParts = (existing ?? "")
		.split(delimiter)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	const merged = dedupePlatformPaths([...existingParts, ...compactStrings(extraPaths)], platform);
	return merged.length > 0 ? merged.join(delimiter) : undefined;
}

/**
 * 组装沙盒内 `mise`、`npm`、`pnpm` 相关的环境变量映射。
 *
 * 所有宿主只读路径都通过显式环境变量传入，避免沙盒重定向 `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`
 * 或 Windows 受限账户 Win32 Token 解析 `~` 后找不到全局配置和安装目录。
 */
export function buildSandboxToolchainEnv(options: SandboxToolchainEnvOptions): Record<string, string> {
	const { platform, baseEnv, toolchain } = options;
	const env: Record<string, string> = {};

	if (toolchain.mise) {
		const effectiveConfigDir = options.miseConfigDirOverride ?? toolchain.mise.configDir;
		const effectiveGlobalConfig = options.miseGlobalConfigFileOverride ?? toolchain.mise.globalConfigFile;
		env.MISE_CONFIG_DIR = effectiveConfigDir;
		if (effectiveGlobalConfig) env.MISE_GLOBAL_CONFIG_FILE = effectiveGlobalConfig;
		env.MISE_DATA_DIR = toolchain.mise.dataDir;
		env.MISE_INSTALLS_DIR = toolchain.mise.installsDir;
		env.MISE_SHIMS_DIR = toolchain.mise.shimsDir;
		if (options.miseCacheDir) env.MISE_CACHE_DIR = options.miseCacheDir;
		if (options.miseStateDir) env.MISE_STATE_DIR = options.miseStateDir;
		const trustedPaths = mergeDelimitedEnvPaths(
			options.miseTrustedConfigPathsOverride ?? toolchain.mise.trustedConfigPaths,
			[options.miseConfigDirOverride],
			platform,
		);
		if (trustedPaths) env.MISE_TRUSTED_CONFIG_PATHS = trustedPaths;
	}

	if (platform === "win32" && toolchain.scoopRoot && !readSandboxEnv(baseEnv, "SCOOP")) {
		env.SCOOP = toolchain.scoopRoot;
	}

	if (toolchain.pnpm?.pnpmHome) {
		env.PNPM_HOME = toolchain.pnpm.pnpmHome;
	}
	const explicitStoreDir =
		readSandboxEnv(baseEnv, "npm_config_store_dir") ??
		readSandboxEnv(baseEnv, "NPM_CONFIG_STORE_DIR") ??
		readSandboxEnv(baseEnv, "PNPM_STORE_DIR");
	if (!explicitStoreDir && toolchain.pnpm?.primaryStoreDir) {
		env.npm_config_store_dir = toolchain.pnpm.primaryStoreDir;
	}

	const hasExplicitNpmCache = Boolean(
		readSandboxEnv(baseEnv, "npm_config_cache") || readSandboxEnv(baseEnv, "NPM_CONFIG_CACHE"),
	);
	if (!hasExplicitNpmCache) {
		env.npm_config_cache = options.npmCacheDir;
	}

	env.npm_config_update_notifier = "false";
	env.NO_UPDATE_NOTIFIER = "1";
	env.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
	if (options.allowNetwork === false) {
		// 离线沙盒关闭 pnpm 自动联网拉取 packageManager 字段指定版本，避免本地已装版本也直接失败。
		env.npm_config_manage_package_manager_versions = "false";
	}

	return env;
}

async function copyRegularTomlTree(sourceDir: string, targetDir: string, depth = 0): Promise<boolean> {
	if (depth > MAX_CONFIG_DEPTH) return false;
	let entries: Dirent[];
	try {
		entries = await readdir(sourceDir, { withFileTypes: true });
	} catch {
		return false;
	}
	let copiedAny = false;
	await mkdir(targetDir, { recursive: true });
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const sourcePath = win32.isAbsolute(sourceDir)
			? win32.join(sourceDir, entry.name)
			: posix.join(sourceDir, entry.name);
		const targetPath = win32.isAbsolute(targetDir)
			? win32.join(targetDir, entry.name)
			: posix.join(targetDir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name.toLowerCase() === "conf.d" || depth > 0) {
				const nestedCopied = await copyRegularTomlTree(sourcePath, targetPath, depth + 1);
				copiedAny ||= nestedCopied;
			}
			continue;
		}
		if (!entry.isFile()) continue;
		const lower = entry.name.toLowerCase();
		// 排除 *.local.toml，减少将本机私密覆盖配置带入沙盒的风险。
		if (!lower.endsWith(".toml") || lower.endsWith(".local.toml")) continue;
		try {
			const fileStats = await stat(sourcePath);
			if (fileStats.size > MAX_CONFIG_FILE_BYTES) continue;
			await copyFile(sourcePath, targetPath);
			copiedAny = true;
		} catch {
			// Ignore individual unreadable config files.
		}
	}
	return copiedAny;
}

async function copyTrustedConfigMarkers(sourceDir: string, targetDir: string): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await readdir(sourceDir, { withFileTypes: true });
	} catch {
		return;
	}
	await mkdir(targetDir, { recursive: true });
	await Promise.all(
		entries
			.filter((entry) => entry.isFile() && !entry.isSymbolicLink())
			.map(async (entry) => {
				const src = win32.isAbsolute(sourceDir)
					? win32.join(sourceDir, entry.name)
					: posix.join(sourceDir, entry.name);
				const dst = win32.isAbsolute(targetDir)
					? win32.join(targetDir, entry.name)
					: posix.join(targetDir, entry.name);
				try {
					await copyFile(src, dst);
				} catch {
					// Ignore individual unreadable trust markers.
				}
			}),
	);
}

/**
 * 为沙盒的隔离 tempRoot 准备工具链可写目录与非敏感只读快照。
 *
 * - Windows 额外快照 `MISE_CONFIG_DIR`（排除 `*.local.toml`）和 `GIT_CONFIG_GLOBAL`，
 *   避免受限账户因缺少宿主 `.config\mise` / `.gitconfig` ACL 而找不到全局配置。
 * - 所有平台若存在宿主 `trusted-configs`，只读同步至 `<tempRoot>/mise-state/trusted-configs`，
 *   仅延续用户在宿主机已显式信任的项目，绝不自动信任未授权目录。
 */
export async function prepareSandboxToolchainState(options: {
	readonly platform: NodeSandboxPlatform;
	readonly tempRoot: string;
	readonly toolchain: ResolvedHostToolchain;
	readonly gitGlobalConfigSource?: string;
	readonly snapshotMiseConfig?: boolean;
	readonly snapshotGitConfig?: boolean;
}): Promise<PreparedSandboxToolchain> {
	const pathApi = pathApiFor(options.platform);
	const npmCacheDir = pathApi.join(options.tempRoot, "npm-cache");
	const dirsToCreate = [
		pathApi.join(options.tempRoot, "home"),
		pathApi.join(options.tempRoot, "xdg", "config"),
		pathApi.join(options.tempRoot, "xdg", "data"),
		pathApi.join(options.tempRoot, "xdg", "cache"),
		pathApi.join(options.tempRoot, "xdg", "state"),
		npmCacheDir,
	];
	if (options.platform === "win32") {
		dirsToCreate.push(
			pathApi.join(options.tempRoot, "appdata", "roaming"),
			pathApi.join(options.tempRoot, "appdata", "local"),
		);
	}
	const miseCacheDir = options.toolchain.mise ? pathApi.join(options.tempRoot, "mise-cache") : undefined;
	const miseStateDir = options.toolchain.mise ? pathApi.join(options.tempRoot, "mise-state") : undefined;
	if (miseCacheDir) dirsToCreate.push(miseCacheDir);
	if (miseStateDir) dirsToCreate.push(miseStateDir);

	await Promise.all(dirsToCreate.map((dir) => mkdir(dir, { recursive: true })));

	let miseConfigDir: string | undefined;
	let miseGlobalConfigFile: string | undefined;
	if (options.toolchain.mise) {
		if (options.toolchain.mise.trustedConfigsDir && miseStateDir) {
			await copyTrustedConfigMarkers(
				options.toolchain.mise.trustedConfigsDir,
				pathApi.join(miseStateDir, "trusted-configs"),
			);
		}
		if (options.snapshotMiseConfig) {
			const snapshotDir = pathApi.join(options.tempRoot, "mise-config");
			const copied = await copyRegularTomlTree(options.toolchain.mise.configDir, snapshotDir);
			const hostGlobalFile = options.toolchain.mise.globalConfigFile;
			if (hostGlobalFile && existsSync(hostGlobalFile)) {
				const targetGlobalFile = pathApi.join(snapshotDir, pathApi.basename(hostGlobalFile));
				try {
					await mkdir(snapshotDir, { recursive: true });
					await copyFile(hostGlobalFile, targetGlobalFile);
					miseGlobalConfigFile = targetGlobalFile;
					miseConfigDir = snapshotDir;
				} catch {
					// Keep directory snapshot if present.
				}
			}
			if (copied) {
				miseConfigDir = snapshotDir;
			}
		}
	}

	let gitGlobalConfigFile: string | undefined;
	if (options.snapshotGitConfig && options.gitGlobalConfigSource && existsSync(options.gitGlobalConfigSource)) {
		const gitDir = pathApi.join(options.tempRoot, "git");
		const targetGitConfig = pathApi.join(gitDir, "config");
		try {
			await mkdir(gitDir, { recursive: true });
			await copyFile(options.gitGlobalConfigSource, targetGitConfig);
			gitGlobalConfigFile = targetGitConfig;
		} catch {
			// Ignore unreadable host git config.
		}
	}

	return {
		...(miseConfigDir ? { miseConfigDir } : {}),
		...(miseGlobalConfigFile ? { miseGlobalConfigFile } : {}),
		...(miseCacheDir ? { miseCacheDir } : {}),
		...(miseStateDir ? { miseStateDir } : {}),
		...(options.toolchain.mise?.trustedConfigPaths
			? { miseTrustedConfigPaths: options.toolchain.mise.trustedConfigPaths }
			: {}),
		npmCacheDir,
		...(gitGlobalConfigFile ? { gitGlobalConfigFile } : {}),
	};
}
