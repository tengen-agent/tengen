import { existsSync } from "node:fs";
import { delimiter, win32 } from "node:path";
import type { CommandToolName } from "../shared/command-tool.js";
import { findExecutablesOnPath } from "./executable-resolver.js";
import { findGitBash, isWslBashLauncher } from "./git-bash-locator.js";

export interface NodeShellCommand {
	readonly executable: string;
	readonly args: readonly string[];
}

export interface ResolveNodeShellOptions {
	readonly customShellPath?: string;
	/** Windows 受限令牌可能拒绝 MSYS2 信号管道，自动选择时使用原生壳；显式设置优先。 */
	readonly sandbox?: boolean;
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

export type NodeShellKind = "powershell" | "posix" | "cmd" | "wsl-launcher" | "unknown";

const POWERSHELL_NAMES = new Set(["pwsh", "pwsh.exe", "powershell", "powershell.exe"]);
const CMD_NAMES = new Set(["cmd", "cmd.exe"]);
const WSL_LAUNCHER_NAMES = new Set(["wsl", "wsl.exe"]);
/**
 * 只放真 POSIX 家族：fish、nushell 之类不接受 `-lc` 的语义，落回 `unknown` 的 `-c`。
 * 用户真要给它们额外参数，用 `shellPath` 指向一层包装脚本。
 */
const POSIX_NAMES = new Set([
	"bash",
	"bash.exe",
	"sh",
	"sh.exe",
	"zsh",
	"zsh.exe",
	"dash",
	"dash.exe",
	"ksh",
	"ksh.exe",
	"mksh",
	"ash",
	"yash",
]);

export function classifyNodeShell(shellPath: string): NodeShellKind {
	if (isWslBashLauncher(shellPath)) return "wsl-launcher";
	const name = win32.basename(shellPath).toLowerCase();
	if (WSL_LAUNCHER_NAMES.has(name)) return "wsl-launcher";
	if (POWERSHELL_NAMES.has(name)) return "powershell";
	if (CMD_NAMES.has(name)) return "cmd";
	if (POSIX_NAMES.has(name)) return "posix";
	return "unknown";
}

export function isWindowsPowerShellShell(shellPath: string): boolean {
	return classifyNodeShell(shellPath) === "powershell";
}

export function isWindowsCmdShell(shellPath: string): boolean {
	return classifyNodeShell(shellPath) === "cmd";
}

export function resolveNodeCommandToolName(shellPath: string): CommandToolName {
	return isWindowsPowerShellShell(shellPath) || isWindowsCmdShell(shellPath) ? "shell" : "bash";
}

function resolveShellArgsForExecutable(shellPath: string): readonly string[] {
	const kind = classifyNodeShell(shellPath);
	if (kind === "wsl-launcher")
		throw new Error(`${shellPath} is a WSL launcher, not a shell. Open the project through a WSL host instead.`);
	if (kind === "posix") return ["-lc"];
	if (kind === "powershell") return WINDOWS_POWERSHELL_ARGS;
	if (kind === "cmd") return WINDOWS_CMD_ARGS;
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

export function resolveNodeShellCommandPrefix(
	shellPath: string,
	userPrefix?: string,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const parts = [userPrefix, getNodeShellCommandPrefix(shellPath, platform)]
		.map((part) => part?.trim())
		.filter((part): part is string => Boolean(part));
	return parts.length > 0 ? parts.join("\n") : undefined;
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
		const gitBash = !options.sandbox && findGitBash({ platform, env, fileExists, findExecutables });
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
	return (command, platform) => findExecutablesOnPath(command, { ...options, platform });
}
