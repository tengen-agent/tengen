import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import type { CodingToolExecutable, CodingToolExecutableResolver } from "@tengen/runtime-tools/coding";

export type { CodingToolExecutable, CodingToolExecutableResolver } from "@tengen/runtime-tools/coding";

export interface LocalCodingToolExecutableResolverOptions {
	readonly binDirectory?: string;
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
	readonly commandExists?: (command: string) => boolean;
}

const executableNames: Record<CodingToolExecutable, string> = {
	fd: "fd",
	rg: "rg",
};

const EXECUTABLE_PROBE_TIMEOUT_MS = 5_000;

/** 识别 mise / Scoop 等位于 `shims` 目录下的转发包装器路径（跨平台兼容 `/` 与 `\`）。 */
export function isShimExecutablePath(candidate: string): boolean {
	const normalized = candidate.replaceAll("/", "\\").toLowerCase();
	return normalized.includes("\\shims\\") || normalized.endsWith("\\shims");
}

function readEnvIgnoreCase(env: NodeJS.ProcessEnv, key: string): string | undefined {
	const target = key.toLowerCase();
	for (const [entryKey, value] of Object.entries(env)) {
		if (entryKey.toLowerCase() === target && typeof value === "string" && value.trim().length > 0) {
			return value.trim();
		}
	}
	return undefined;
}

/** 按 PATH 顺序查找同名可执行文件，不依赖外部 `where`/`which` 进程。 */
export function findExecutablesOnPath(
	command: string,
	options: {
		readonly env?: NodeJS.ProcessEnv;
		readonly platform?: NodeJS.Platform;
		readonly fileExists?: (path: string) => boolean;
	} = {},
): string[] {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const fileExists = options.fileExists ?? existsSync;
	const pathValue = readEnvIgnoreCase(env, "PATH");
	if (!pathValue) return [];

	const pathApi = platform === "win32" ? win32 : posix;
	const fileName = platform === "win32" && !command.toLowerCase().endsWith(".exe") ? `${command}.exe` : command;
	const seen = new Set<string>();
	const matches: string[] = [];

	for (const rawEntry of pathValue.split(pathApi.delimiter)) {
		const directory = rawEntry.trim().replace(/^"(.*)"$/, "$1");
		if (!directory) continue;
		const candidate = pathApi.join(directory, fileName);
		const normalizedKey = platform === "win32" ? candidate.replaceAll("/", "\\").toLowerCase() : candidate;
		if (seen.has(normalizedKey)) continue;
		seen.add(normalizedKey);
		if (fileExists(candidate)) matches.push(candidate);
	}

	return matches;
}

/** 通过 `--version` 且退出码为 0 验证可执行文件真实可用，避免损坏的 shim 假阳性通过。 */
export function probeExecutableVersion(command: string): boolean {
	try {
		const result = spawnSync(command, ["--version"], {
			stdio: "ignore",
			timeout: EXECUTABLE_PROBE_TIMEOUT_MS,
			windowsHide: true,
		});
		return result.error === undefined && result.status === 0;
	} catch {
		return false;
	}
}

export function createLocalCodingToolExecutableResolver(
	options: LocalCodingToolExecutableResolverOptions = {},
): CodingToolExecutableResolver {
	const fileExists = options.fileExists ?? existsSync;
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const hasCustomCommandExists = options.commandExists !== undefined;
	const commandExists = options.commandExists ?? probeExecutableVersion;

	return {
		async resolve(tool) {
			const executableName = executableNames[tool];
			if (options.binDirectory) {
				const localPath = join(options.binDirectory, `${executableName}${platform === "win32" ? ".exe" : ""}`);
				if (fileExists(localPath)) return localPath;
			}
			// 显式注入了自定义 commandExists 时保持原有查找约定，避免破坏调用方单测替身。
			if (hasCustomCommandExists && options.env === undefined) {
				return commandExists(executableName) ? executableName : undefined;
			}
			const candidates = findExecutablesOnPath(executableName, { env, platform, fileExists });
			const orderedCandidates = [
				...candidates.filter((candidate) => !isShimExecutablePath(candidate)),
				...candidates.filter((candidate) => isShimExecutablePath(candidate)),
			];
			for (const candidate of orderedCandidates) {
				if (commandExists(candidate)) return candidate;
			}
			return candidates.length === 0 && commandExists(executableName) ? executableName : undefined;
		},
	};
}
