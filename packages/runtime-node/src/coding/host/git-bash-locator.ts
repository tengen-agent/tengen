import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { findExecutablesOnPath, isShimExecutablePath } from "./executable-resolver.js";

export interface BashLocatorOptions {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
	readonly findExecutables?: (command: string, platform: NodeJS.Platform) => readonly string[];
}

export function findGitBash(options: BashLocatorOptions = {}): string | undefined {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const fileExists = options.fileExists ?? existsSync;
	for (const path of [env.TENGEN_BASH, env.GIT_BASH]) {
		if (path && !isWslBashLauncher(path, env) && fileExists(path)) return path;
	}
	if (platform !== "win32") return ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"].find(fileExists);
	const findExecutables =
		options.findExecutables ?? ((command: string) => findExecutablesOnPath(command, { platform, env, fileExists }));
	return findWindowsGitBash({ env, fileExists, findExecutables });
}

function findWindowsGitBash(options: {
	readonly env: NodeJS.ProcessEnv;
	readonly fileExists: (path: string) => boolean;
	readonly findExecutables: (command: string, platform: NodeJS.Platform) => readonly string[];
}): string | undefined {
	const pathBashes = options
		.findExecutables("bash.exe", "win32")
		.filter((candidate) => !isWslBashLauncher(candidate, options.env));
	const directPathBash = pathBashes.find((candidate) => !isShimExecutablePath(candidate));
	if (directPathBash) return directPathBash;

	for (const candidate of getStandardGitBashCandidates(options.env)) {
		if (options.fileExists(candidate)) return candidate;
	}

	for (const gitPath of options.findExecutables("git.exe", "win32")) {
		for (const candidate of deriveGitBashCandidatesFromGitExe(gitPath)) {
			if (options.fileExists(candidate)) return candidate;
		}
	}

	return pathBashes[0];
}

export function isWslBashLauncher(candidate: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const normalized = candidate.replaceAll("/", "\\").toLowerCase();
	if (
		normalized.endsWith("\\windows\\system32\\bash.exe") ||
		normalized.endsWith("\\windows\\syswow64\\bash.exe") ||
		normalized.endsWith("\\windowsapps\\bash.exe")
	) {
		return true;
	}
	const systemRoot = readEnvIgnoreCase(env, "SystemRoot")?.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
	if (
		systemRoot &&
		(normalized === `${systemRoot}\\system32\\bash.exe` || normalized === `${systemRoot}\\syswow64\\bash.exe`)
	) {
		return true;
	}
	return false;
}

function getScoopRoots(env: NodeJS.ProcessEnv): string[] {
	const roots: string[] = [];
	const scoop = readEnvIgnoreCase(env, "SCOOP");
	if (scoop) roots.push(scoop);
	const userProfile = readEnvIgnoreCase(env, "USERPROFILE");
	if (userProfile) roots.push(win32.join(userProfile, "scoop"));
	const scoopGlobal = readEnvIgnoreCase(env, "SCOOP_GLOBAL");
	if (scoopGlobal) roots.push(scoopGlobal);
	const programData = readEnvIgnoreCase(env, "ProgramData");
	if (programData) roots.push(win32.join(programData, "scoop"));
	const seen = new Set<string>();
	return roots.filter((root) => {
		const key = root.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function getStandardGitBashCandidates(env: NodeJS.ProcessEnv): string[] {
	const roots = [
		readEnvIgnoreCase(env, "ProgramFiles") ?? "C:\\Program Files",
		readEnvIgnoreCase(env, "ProgramFiles(x86)") ?? "C:\\Program Files (x86)",
	];
	const localAppData = readEnvIgnoreCase(env, "LOCALAPPDATA");
	const gitDirs = [
		...roots.map((root) => win32.join(root, "Git")),
		...(localAppData ? [win32.join(localAppData, "Programs", "Git")] : []),
		...getScoopRoots(env).map((root) => win32.join(root, "apps", "git", "current")),
	];
	return gitDirs.flatMap((gitDir) => [
		win32.join(gitDir, "bin", "bash.exe"),
		win32.join(gitDir, "usr", "bin", "bash.exe"),
	]);
}

function deriveGitBashCandidatesFromGitExe(gitExePath: string): string[] {
	const dir = win32.dirname(gitExePath);
	const dirName = win32.basename(dir).toLowerCase();
	let gitRoot: string | undefined;
	if (dirName === "cmd" || dirName === "bin") {
		const parent = win32.dirname(dir);
		const parentName = win32.basename(parent).toLowerCase();
		gitRoot =
			parentName === "mingw64" || parentName === "mingw32" || parentName === "usr" ? win32.dirname(parent) : parent;
	}
	if (!gitRoot || gitRoot === dir) return [];
	return [win32.join(gitRoot, "bin", "bash.exe"), win32.join(gitRoot, "usr", "bin", "bash.exe")];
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
