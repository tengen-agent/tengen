import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { AvailableTerminalShell, PosixTerminalShellId, TerminalShellId } from "../../shared/terminal-ipc.js";

/**
 * 交互式终端的 shell 选择与本机可用终端探测。
 *
 * 刻意不复用 `packages/runtime-node` 的 `resolveNodeShell`：那个解析出来的是一次性
 * 非交互调用（`-c` / `-NoProfile -NonInteractive -Command`），用它起终端会得到一个
 * 读不到用户 profile、没有别名、拿不到 nvm/pyenv 注入的 PATH 的壳，而且 `-c` 还要求
 * 后面跟命令串。终端要的正好相反：登录 shell、不带命令、交互性由 PTY 提供。
 */

export interface TerminalShellInvocation {
	readonly file: string;
	readonly args: readonly string[];
}

export interface DetectTerminalShellsOptions {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
}

export interface ResolveTerminalShellOptions extends DetectTerminalShellsOptions {
	/** 用户在设置里选择的终端类型（未设置或目标未安装时按默认优先级回退）。 */
	readonly preferredShell?: TerminalShellId;
	/** 用户在设置里自定义的 shell 路径。 */
	readonly customShellPath?: string;
}

const POSIX_FALLBACKS = ["/bin/zsh", "/bin/bash", "/bin/sh"];
const POSIX_STANDARD_DIRS = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
const POSIX_SHELL_PRIORITY: readonly PosixTerminalShellId[] = ["zsh", "bash", "fish", "sh"];

/**
 * 按两种分隔符取文件名：跨平台解析 Windows 路径时不能用 `node:path` 的 basename，
 * 它在 posix 宿主上不认反斜杠，会把整条 `C:\...\pwsh.exe` 当成文件名。
 */
function shellFileName(file: string): string {
	const separator = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
	return (separator === -1 ? file : file.slice(separator + 1)).toLowerCase();
}

function isPowerShell(file: string): boolean {
	return ["pwsh.exe", "pwsh", "powershell.exe", "powershell"].includes(shellFileName(file));
}

function isBash(file: string): boolean {
	return ["bash.exe", "bash"].includes(shellFileName(file));
}

/** 登录参数：只有这样才能拿到用户 profile 注入的 PATH，与远端 helper 的 `$SHELL -l` 一致。 */
function posixArgs(): readonly string[] {
	return ["-l"];
}

function windowsArgs(file: string): readonly string[] {
	// 不带 -Command / -NonInteractive：那些会让 shell 跑完就退。
	if (isPowerShell(file)) return ["-NoLogo"];
	// Git Bash 作为交互式登录 shell 启动才能加载 /etc/profile 与常用 PATH。
	if (isBash(file)) return ["--login", "-i"];
	return [];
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

function dedupeWindowsPaths(paths: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const candidate of paths) {
		const normalized = candidate.replaceAll("/", "\\").toLowerCase();
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		result.push(candidate);
	}
	return result;
}

function isShimPath(candidate: string): boolean {
	return candidate.replaceAll("/", "\\").toLowerCase().includes("\\shims\\");
}

function findWindowsExecutablesOnPath(
	exeName: string,
	env: NodeJS.ProcessEnv,
	fileExists: (path: string) => boolean,
): string[] {
	const pathValue = readEnvIgnoreCase(env, "PATH");
	if (!pathValue) return [];
	const matches: string[] = [];
	for (const rawDir of pathValue.split(";")) {
		const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
		if (!dir) continue;
		const candidate = win32.join(dir, exeName);
		if (fileExists(candidate)) matches.push(candidate);
	}
	const deduped = dedupeWindowsPaths(matches);
	// 优先真实安装目录，避免 ConPTY 经由 Scoop shim 多包一层导致前台进程检测失真。
	return [...deduped.filter((item) => !isShimPath(item)), ...deduped.filter((item) => isShimPath(item))];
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
	return dedupeWindowsPaths(roots);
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

function detectWindowsPwsh(env: NodeJS.ProcessEnv, fileExists: (path: string) => boolean): string | undefined {
	const programFiles = readEnvIgnoreCase(env, "ProgramFiles") ?? "C:\\Program Files";
	const programFilesX86 = readEnvIgnoreCase(env, "ProgramFiles(x86)") ?? "C:\\Program Files (x86)";
	const localAppData = readEnvIgnoreCase(env, "LOCALAPPDATA");
	const userProfile = readEnvIgnoreCase(env, "USERPROFILE");
	const standard = dedupeWindowsPaths([
		win32.join(programFiles, "PowerShell", "7", "pwsh.exe"),
		win32.join(programFilesX86, "PowerShell", "7", "pwsh.exe"),
		...(localAppData ? [win32.join(localAppData, "Microsoft", "PowerShell", "pwsh.exe")] : []),
		...getScoopRoots(env).map((root) => win32.join(root, "apps", "pwsh", "current", "pwsh.exe")),
		...(userProfile ? [win32.join(userProfile, ".dotnet", "tools", "pwsh.exe")] : []),
	]);
	const standardFound = standard.find((candidate) => fileExists(candidate));
	if (standardFound) return standardFound;
	return findWindowsExecutablesOnPath("pwsh.exe", env, fileExists)[0];
}

function detectWindowsPowerShell5(env: NodeJS.ProcessEnv, fileExists: (path: string) => boolean): string | undefined {
	const systemRoot = readEnvIgnoreCase(env, "SystemRoot") ?? "C:\\Windows";
	const standard = dedupeWindowsPaths([
		win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
	]);
	const standardFound = standard.find((candidate) => fileExists(candidate));
	if (standardFound) return standardFound;
	return findWindowsExecutablesOnPath("powershell.exe", env, fileExists)[0];
}

function detectWindowsCmd(env: NodeJS.ProcessEnv, fileExists: (path: string) => boolean): string | undefined {
	const systemRoot = readEnvIgnoreCase(env, "SystemRoot") ?? "C:\\Windows";
	const comspec = readEnvIgnoreCase(env, "COMSPEC");
	const standard = dedupeWindowsPaths([
		...(comspec && shellFileName(comspec) === "cmd.exe" ? [comspec] : []),
		win32.join(systemRoot, "System32", "cmd.exe"),
		"C:\\Windows\\System32\\cmd.exe",
	]);
	const standardFound = standard.find((candidate) => fileExists(candidate));
	if (standardFound) return standardFound;
	return findWindowsExecutablesOnPath("cmd.exe", env, fileExists)[0];
}

function detectWindowsGitBash(env: NodeJS.ProcessEnv, fileExists: (path: string) => boolean): string | undefined {
	const programFiles = readEnvIgnoreCase(env, "ProgramFiles") ?? "C:\\Program Files";
	const programFilesX86 = readEnvIgnoreCase(env, "ProgramFiles(x86)") ?? "C:\\Program Files (x86)";
	const localAppData = readEnvIgnoreCase(env, "LOCALAPPDATA");
	const gitDirs = dedupeWindowsPaths([
		win32.join(programFiles, "Git"),
		win32.join(programFilesX86, "Git"),
		...(localAppData ? [win32.join(localAppData, "Programs", "Git")] : []),
		...getScoopRoots(env).map((root) => win32.join(root, "apps", "git", "current")),
	]);
	const standard = dedupeWindowsPaths(
		gitDirs.flatMap((gitDir) => [
			win32.join(gitDir, "bin", "bash.exe"),
			win32.join(gitDir, "usr", "bin", "bash.exe"),
		]),
	);
	const standardFound = standard.find((candidate) => fileExists(candidate));
	if (standardFound) return standardFound;

	for (const gitExe of findWindowsExecutablesOnPath("git.exe", env, fileExists)) {
		for (const candidate of deriveGitBashCandidatesFromGitExe(gitExe)) {
			if (fileExists(candidate)) return candidate;
		}
	}

	const pathBashes = findWindowsExecutablesOnPath("bash.exe", env, fileExists).filter(
		(candidate) => !isWindowsWslOrStoreBash(candidate, env),
	);
	return pathBashes[0];
}

function detectPosixShellPath(
	id: PosixTerminalShellId,
	env: NodeJS.ProcessEnv,
	fileExists: (path: string) => boolean,
): string | undefined {
	const pathValue = readEnvIgnoreCase(env, "PATH");
	const pathDirs = pathValue ? pathValue.split(":").filter((dir) => dir.length > 0) : [];
	const candidates = new Set<string>([
		...POSIX_STANDARD_DIRS.map((dir) => posix.join(dir, id)),
		...pathDirs.map((dir) => posix.join(dir, id)),
	]);
	for (const candidate of candidates) {
		if (fileExists(candidate)) return candidate;
	}
	return undefined;
}

function posixShellIdFromPath(file: string): PosixTerminalShellId | undefined {
	const name = shellFileName(file);
	if (name === "zsh" || name === "bash" || name === "fish" || name === "sh") return name;
	return undefined;
}

/**
 * 探测本机已安装的交互式终端，按默认优先级返回。
 *
 * Windows 顺序固定为：`pwsh` (7) > `powershell` (5) > `cmd` > `git-bash`。
 */
export function detectAvailableTerminalShells(options: DetectTerminalShellsOptions = {}): AvailableTerminalShell[] {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const fileExists = options.fileExists ?? existsSync;

	if (platform === "win32") {
		const detected: AvailableTerminalShell[] = [];
		const pwsh = detectWindowsPwsh(env, fileExists);
		if (pwsh) detected.push({ id: "pwsh", path: pwsh });
		const powershell = detectWindowsPowerShell5(env, fileExists);
		if (powershell) detected.push({ id: "powershell", path: powershell });
		const cmd = detectWindowsCmd(env, fileExists);
		if (cmd) detected.push({ id: "cmd", path: cmd });
		const gitBash = detectWindowsGitBash(env, fileExists);
		if (gitBash) detected.push({ id: "git-bash", path: gitBash });
		return detected;
	}

	const detected: AvailableTerminalShell[] = [];
	const seen = new Set<PosixTerminalShellId>();
	const fromEnv = env.SHELL;
	if (fromEnv && fileExists(fromEnv)) {
		const envId = posixShellIdFromPath(fromEnv);
		if (envId) {
			seen.add(envId);
			detected.push({ id: envId, path: fromEnv });
		}
	}
	for (const id of POSIX_SHELL_PRIORITY) {
		if (seen.has(id)) continue;
		const path = detectPosixShellPath(id, env, fileExists);
		if (path) {
			seen.add(id);
			detected.push({ id, path });
		}
	}
	return detected;
}

export function resolveTerminalShell(options: ResolveTerminalShellOptions = {}): TerminalShellInvocation {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const fileExists = options.fileExists ?? existsSync;

	if (options.customShellPath) {
		if (!fileExists(options.customShellPath)) {
			// 自定义路径写错时报错而不是悄悄换一个：用户会以为自己的配置生效了。
			throw new Error(`Custom shell path not found: ${options.customShellPath}`);
		}
		return {
			file: options.customShellPath,
			args: platform === "win32" ? windowsArgs(options.customShellPath) : posixArgs(),
		};
	}

	if (platform === "win32") {
		const available = detectAvailableTerminalShells({ platform, env, fileExists });
		const preferred = options.preferredShell
			? available.find((shell) => shell.id === options.preferredShell)
			: undefined;
		const selected = preferred ?? available[0];
		if (selected) return { file: selected.path, args: windowsArgs(selected.path) };
		const file = readEnvIgnoreCase(env, "COMSPEC") ?? "cmd.exe";
		return { file, args: windowsArgs(file) };
	}

	if (options.preferredShell) {
		const available = detectAvailableTerminalShells({ platform, env, fileExists });
		const preferred = available.find((shell) => shell.id === options.preferredShell);
		if (preferred) return { file: preferred.path, args: posixArgs() };
	}

	const fromEnv = env.SHELL;
	if (fromEnv && fileExists(fromEnv)) return { file: fromEnv, args: posixArgs() };
	const fallback = POSIX_FALLBACKS.find((candidate) => fileExists(candidate));
	return { file: fallback ?? "/bin/sh", args: posixArgs() };
}

/** Tengen 内部用的变量不该漏进用户终端，否则子进程行为会跟着宿主跑偏。 */
const STRIPPED_ENV_PREFIXES = ["TENGEN_", "ELECTRON_"];
const STRIPPED_ENV_KEYS = ["NODE_OPTIONS", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "DISPLAY_ASKPASS"];

export function createTerminalEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
		if (STRIPPED_ENV_KEYS.includes(key)) continue;
		result[key] = value;
	}
	// 让远端/本地程序知道这是个真终端且支持真彩色，否则 ls 不上色、TUI 走降级渲染。
	result.TERM = "xterm-256color";
	result.COLORTERM = "truecolor";
	return result;
}
