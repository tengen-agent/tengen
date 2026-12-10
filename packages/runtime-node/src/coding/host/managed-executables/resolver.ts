import { existsSync, mkdirSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import type { CodingToolExecutable, CodingToolExecutableResolver } from "@tengen/runtime-tools";
import { findExecutablesOnPath, isShimExecutablePath, probeExecutableVersion } from "../executable-resolver.js";
import { defaultCodingToolArchiveOperations, installCodingToolArchive } from "./archive-installer.js";
import { createCodingToolDownloadPlan, getCodingToolReleaseConfig } from "./catalog.js";
import { downloadCodingToolArchiveWithRetry, fetchLatestCodingToolVersion } from "./network.js";

const TERMUX_PACKAGES: Record<CodingToolExecutable, string> = { fd: "fd", rg: "ripgrep" };

export type ResolveCodingToolExecutable = (tool: CodingToolExecutable, silent?: boolean) => Promise<string | undefined>;

export interface ManagedCodingToolExecutableDependencies {
	readonly getPath: (tool: CodingToolExecutable) => string | null;
	readonly isOffline: () => boolean;
	readonly platform: () => string;
	readonly download: (tool: CodingToolExecutable) => Promise<string>;
}

export interface ManagedCodingToolExecutableResolverOptions {
	readonly toolsDirectory: string;
	readonly resolveExecutable?: ResolveCodingToolExecutable;
	readonly report?: (message: string) => void;
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
	readonly probeExecutable?: (command: string) => boolean;
}

function readCurrentPathSnapshot(env: NodeJS.ProcessEnv): string {
	for (const [key, value] of Object.entries(env)) {
		if (key.toLowerCase() === "path" && typeof value === "string") return value;
	}
	return "";
}

export function createManagedCodingToolExecutableResolver(
	options: ManagedCodingToolExecutableResolverOptions,
): CodingToolExecutableResolver {
	if (options.resolveExecutable) {
		const resolveExecutable = options.resolveExecutable;
		return { resolve: (tool) => resolveExecutable(tool, true) };
	}

	const fileExists = options.fileExists ?? existsSync;
	const cache = new Map<CodingToolExecutable, { readonly pathSnapshot: string; readonly resolvedPath: string }>();

	return {
		async resolve(tool) {
			const env = options.env ?? process.env;
			const pathSnapshot = readCurrentPathSnapshot(env);
			const cached = cache.get(tool);
			if (cached && cached.pathSnapshot === pathSnapshot && fileExists(cached.resolvedPath)) {
				return cached.resolvedPath;
			}
			const resolved = await ensureManagedCodingToolExecutable(tool, {
				...options,
				env,
				fileExists,
				silent: true,
			});
			if (resolved) cache.set(tool, { pathSnapshot, resolvedPath: resolved });
			else cache.delete(tool);
			return resolved;
		},
	};
}

export async function resolveManagedCodingToolExecutable(
	tool: CodingToolExecutable,
	silent: boolean,
	dependencies: ManagedCodingToolExecutableDependencies,
	report: (message: string) => void = console.log,
): Promise<string | undefined> {
	const existingPath = dependencies.getPath(tool);
	if (existingPath) return existingPath;
	const config = getCodingToolReleaseConfig(tool);
	if (dependencies.isOffline()) {
		if (!silent) report(`${config.name} not found. Offline mode enabled, skipping download.`);
		return undefined;
	}
	if (dependencies.platform() === "android") {
		if (!silent) report(`${config.name} not found. Install with: pkg install ${TERMUX_PACKAGES[tool]}`);
		return undefined;
	}
	if (!silent) report(`${config.name} not found. Downloading...`);
	try {
		const path = await dependencies.download(tool);
		if (!silent) report(`${config.name} installed to ${path}`);
		return path;
	} catch (error) {
		if (!silent) report(`Failed to download ${config.name}: ${error instanceof Error ? error.message : error}`);
		return undefined;
	}
}

export interface EnsureManagedCodingToolExecutableOptions {
	readonly toolsDirectory: string;
	readonly silent?: boolean;
	readonly report?: (message: string) => void;
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
	readonly probeExecutable?: (command: string) => boolean;
}

export function ensureManagedCodingToolExecutable(
	tool: CodingToolExecutable,
	options: EnsureManagedCodingToolExecutableOptions,
): Promise<string | undefined> {
	const dependencies = createDefaultManagedExecutableDependencies(options);
	return resolveManagedCodingToolExecutable(tool, options.silent ?? false, dependencies, options.report);
}

export interface ManagedCodingToolPathLookupOptions {
	readonly toolsDirectory: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly fileExists?: (path: string) => boolean;
	readonly probeExecutable?: (command: string) => boolean;
}

/**
 * 宿主机优先查找可用的 `rg`/`fd`：
 * 1. 宿主 PATH 上通过探针校验的非 shim 二进制；
 * 2. 宿主 PATH 上通过探针校验的 shim（如 mise/Scoop shim），避免已有宿主工具仍联网下载；
 * 3. Tengen 托管目录中已存在的二进制作为兜底。
 */
export function findPreferredManagedCodingToolPath(
	tool: CodingToolExecutable,
	options: ManagedCodingToolPathLookupOptions,
): string | null {
	const config = getCodingToolReleaseConfig(tool);
	const currentPlatform = options.platform ?? platform();
	const fileExists = options.fileExists ?? existsSync;
	const probeExecutable = options.probeExecutable ?? probeExecutableVersion;

	const candidates = findExecutablesOnPath(config.binaryName, {
		env: options.env,
		platform: currentPlatform,
		fileExists,
	});
	const orderedCandidates = [
		...candidates.filter((candidate) => !isShimExecutablePath(candidate)),
		...candidates.filter((candidate) => isShimExecutablePath(candidate)),
	];
	for (const candidate of orderedCandidates) {
		if (probeExecutable(candidate)) return candidate;
	}

	const localPath = join(options.toolsDirectory, `${config.binaryName}${currentPlatform === "win32" ? ".exe" : ""}`);
	if (fileExists(localPath)) return localPath;
	return null;
}

function createDefaultManagedExecutableDependencies(
	options: Pick<
		EnsureManagedCodingToolExecutableOptions,
		"toolsDirectory" | "platform" | "env" | "fileExists" | "probeExecutable"
	>,
): ManagedCodingToolExecutableDependencies {
	return {
		getPath: (tool) =>
			findPreferredManagedCodingToolPath(tool, {
				toolsDirectory: options.toolsDirectory,
				platform: options.platform,
				env: options.env,
				fileExists: options.fileExists,
				probeExecutable: options.probeExecutable,
			}),
		isOffline: isOfflineModeEnabled,
		platform: () => options.platform ?? platform(),
		download: (tool) => downloadManagedCodingTool(tool, options.toolsDirectory),
	};
}

function isOfflineModeEnabled(): boolean {
	const value = process.env.PI_OFFLINE;
	return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

async function downloadManagedCodingTool(tool: CodingToolExecutable, toolsDirectory: string): Promise<string> {
	const config = getCodingToolReleaseConfig(tool);
	const currentPlatform = platform();
	const currentArchitecture = arch();
	const version = await fetchLatestCodingToolVersion(config.repository);
	const plan = createCodingToolDownloadPlan({
		tool,
		version,
		platform: currentPlatform,
		architecture: currentArchitecture,
		toolsDirectory,
	});
	if (!plan) throw new Error(`Unsupported platform: ${currentPlatform}/${currentArchitecture}`);

	mkdirSync(toolsDirectory, { recursive: true });
	await downloadCodingToolArchiveWithRetry(plan.downloadUrl, plan.archivePath);
	const extractDirectory = join(
		toolsDirectory,
		`extract_tmp_${config.binaryName}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
	);
	mkdirSync(extractDirectory, { recursive: true });
	return installCodingToolArchive({
		plan,
		extractDirectory,
		platform: currentPlatform,
		operations: defaultCodingToolArchiveOperations,
	});
}
