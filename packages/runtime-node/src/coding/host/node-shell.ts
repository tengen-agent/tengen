import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, win32 } from "node:path";
import type { CommandToolName } from "../shared/command-tool.js";

export interface NodeShellCommand {
	readonly executable: string;
	readonly args: readonly string[];
}

export interface ResolveNodeShellOptions {
	readonly customShellPath?: string;
	readonly settingsPath?: string;
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
	readonly findExecutable?: (command: string, platform: NodeJS.Platform) => string | undefined;
	readonly findExecutables?: (command: string, platform: NodeJS.Platform) => readonly string[];
}

export const WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX = [
	"[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
	"$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
	'$PSDefaultParameterValues["Get-Content:Encoding"] = "UTF8"',
].join("\n");

const WINDOWS_POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] as const;
const WINDOWS_CMD_ARGS = ["/d", "/s", "/c"] as const;
const POSIX_SHELL_ARGS = ["-c"] as const;

function shellFileName(shellPath: string): string {
	return win32.basename(shellPath).toLowerCase();
}

export function isWindowsPowerShellShell(shellPath: string): boolean {
	return ["powershell.exe", "powershell", "pwsh.exe", "pwsh"].includes(shellFileName(shellPath));
}

export function isWindowsCmdShell(shellPath: string): boolean {
	return ["cmd.exe", "cmd"].includes(shellFileName(shellPath));
}

export function resolveNodeCommandToolName(shellPath: string): CommandToolName {
	return isWindowsPowerShellShell(shellPath) || isWindowsCmdShell(shellPath) ? "shell" : "bash";
}

function resolveShellArgsForExecutable(shellPath: string): readonly string[] {
	if (isWindowsPowerShellShell(shellPath)) return WINDOWS_POWERSHELL_ARGS;
	if (isWindowsCmdShell(shellPath)) return WINDOWS_CMD_ARGS;
	return POSIX_SHELL_ARGS;
}

export function getNodeShellCommandPrefix(
	shellPath: string,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	return platform === "win32" && isWindowsPowerShellShell(shellPath)
		? WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX
		: undefined;
}

export function prependCommandPrefixes(command: string, prefixes: Array<string | undefined>): string {
	return [...prefixes.filter((prefix): prefix is string => Boolean(prefix?.trim())), command].join("\n");
}

export function resolveNodeShell(options: ResolveNodeShellOptions = {}): NodeShellCommand {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const fileExists = options.fileExists ?? existsSync;
	const findExecutables = createExecutablesFinder(options);
	const findFirstExecutable = (command: string): string | undefined => findExecutables(command, platform)[0];

	if (options.customShellPath) {
		if (!fileExists(options.customShellPath)) {
			const location = options.settingsPath ? ` in ${options.settingsPath}` : "";
			throw new Error(`Custom shell path not found: ${options.customShellPath}\nPlease update shellPath${location}`);
		}
		return { executable: options.customShellPath, args: [...resolveShellArgsForExecutable(options.customShellPath)] };
	}

	if (platform === "win32") {
		const gitBash = findWindowsGitBash({ env, fileExists, findExecutables });
		if (gitBash) return { executable: gitBash, args: [...POSIX_SHELL_ARGS] };
		const pwsh = findFirstExecutable("pwsh.exe");
		if (pwsh) return { executable: pwsh, args: [...WINDOWS_POWERSHELL_ARGS] };
		const powershell = findFirstExecutable("powershell.exe");
		if (powershell) {
			return {
				executable: powershell,
				args: [...WINDOWS_POWERSHELL_ARGS],
			};
		}
		return { executable: findFirstExecutable("cmd.exe") ?? "cmd.exe", args: [...WINDOWS_CMD_ARGS] };
	}

	if (fileExists("/bin/bash")) return { executable: "/bin/bash", args: [...POSIX_SHELL_ARGS] };
	const bash = findFirstExecutable("bash");
	return bash ? { executable: bash, args: [...POSIX_SHELL_ARGS] } : { executable: "sh", args: [...POSIX_SHELL_ARGS] };
}

export function createNodeShellEnvironment(
	binDirectory: string,
	environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const pathKey = Object.keys(environment).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const currentPath = environment[pathKey] ?? "";
	const hasBinDirectory = currentPath.split(delimiter).filter(Boolean).includes(binDirectory);
	return {
		...environment,
		[pathKey]: hasBinDirectory ? currentPath : [binDirectory, currentPath].filter(Boolean).join(delimiter),
	};
}

function createExecutablesFinder(
	options: ResolveNodeShellOptions,
): (command: string, platform: NodeJS.Platform) => readonly string[] {
	if (options.findExecutables) return options.findExecutables;
	if (options.findExecutable) {
		const singleFinder = options.findExecutable;
		return (command, platform) => {
			const found = singleFinder(command, platform);
			return found ? [found] : [];
		};
	}
	return defaultFindExecutables;
}

function findWindowsGitBash(options: {
	readonly env: NodeJS.ProcessEnv;
	readonly fileExists: (path: string) => boolean;
	readonly findExecutables: (command: string, platform: NodeJS.Platform) => readonly string[];
}): string | undefined {
	const pathBashes = options
		.findExecutables("bash.exe", "win32")
		.filter((candidate) => !isWindowsWslOrStoreBash(candidate, options.env));
	const directPathBash = pathBashes.find((candidate) => !isShimPath(candidate));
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

function isWindowsWslOrStoreBash(candidate: string, env: NodeJS.ProcessEnv): boolean {
	const normalized = candidate.replaceAll("/", "\\").toLowerCase();
	if (
		normalized.endsWith("\\windows\\system32\\bash.exe") ||
		normalized.endsWith("\\windows\\syswow64\\bash.exe") ||
		normalized.endsWith("\\microsoft\\windowsapps\\bash.exe")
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

function isShimPath(candidate: string): boolean {
	return candidate.replaceAll("/", "\\").toLowerCase().includes("\\shims\\");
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

function defaultFindExecutables(command: string, platform: NodeJS.Platform): readonly string[] {
	try {
		const lookup = platform === "win32" ? "where" : "which";
		const result = spawnSync(lookup, [command], { encoding: "utf-8", timeout: 5_000 });
		if (result.status !== 0 || !result.stdout) return [];
		return result.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && existsSync(line));
	} catch {
		return [];
	}
}
