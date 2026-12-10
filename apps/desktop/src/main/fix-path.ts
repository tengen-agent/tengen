import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, win32 } from "node:path";
import { getAppLogger } from "./logger.js";

const log = getAppLogger("fix-path");

// 唯一标记,把 $PATH 从登录 shell 的输出里精确截出来,规避 profile 里的 banner/echo 污染。
const MARKER = "__TENGEN_PATH_MARKER__";

export interface FixWindowsMisePathOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
	readonly readTextFile?: (path: string) => string;
}

function normalizeWindowsDirKey(directory: string): string {
	const unquoted = directory.trim().replace(/^"(.*)"$/, "$1");
	return win32
		.normalize(unquoted)
		.replace(/[\\/]+$/, "")
		.toLowerCase();
}

/** 解析 Scoop `.shim` 文件中的 `path = "..."` 目标可执行文件路径。 */
export function parseScoopShimTarget(content: string): string | undefined {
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

/**
 * Windows 下把 Scoop `mise.shim` 指向的真实 `mise.exe` 目录前置到 `scoop\shims` 之前。
 *
 * Scoop 默认只把 `~\scoop\shims` 写入用户 PATH。GUI 进程未经过登录 shell 激活时，
 * `bash -c`（经 `BASH_ENV` 执行 `mise activate bash`）与 `mise\shims` 内部转发都会命中
 * Scoop shim；前置真实 `bin` 目录后即可直接调用 `mise.exe`，绕开 Scoop shim 转发故障，
 * 且纯文件系统读取无子进程开销、重复调用幂等。
 */
export function fixWindowsScoopMisePath(options: FixWindowsMisePathOptions = {}): string | undefined {
	const env = options.env ?? process.env;
	const fileExists = options.fileExists ?? existsSync;
	const readTextFile = options.readTextFile ?? ((path) => readFileSync(path, "utf-8"));

	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const rawPath = env[pathKey];
	if (!rawPath) return undefined;

	const entries = rawPath.split(";").filter((entry) => entry.trim().length > 0);
	const shimIndex = entries.findIndex((entry) => {
		const dir = entry.trim().replace(/^"(.*)"$/, "$1");
		const normalized = normalizeWindowsDirKey(dir);
		if (!normalized.endsWith("\\shims")) return false;
		return fileExists(win32.join(dir, "mise.shim"));
	});
	if (shimIndex === -1) return undefined;

	const shimDir = entries[shimIndex].trim().replace(/^"(.*)"$/, "$1");
	const shimFile = win32.join(shimDir, "mise.shim");
	let content: string;
	try {
		content = readTextFile(shimFile);
	} catch {
		return undefined;
	}
	const rawTarget = parseScoopShimTarget(content);
	if (!rawTarget) return undefined;

	const targetPath = win32.isAbsolute(rawTarget) ? rawTarget : win32.resolve(shimDir, rawTarget);
	if (!fileExists(targetPath)) return undefined;

	const targetDir = win32.dirname(targetPath);
	const targetKey = normalizeWindowsDirKey(targetDir);
	const existingIndex = entries.findIndex((entry) => normalizeWindowsDirKey(entry) === targetKey);
	if (existingIndex !== -1 && existingIndex < shimIndex) return undefined;

	const nextEntries = entries.filter((_, index) => index !== existingIndex);
	nextEntries.splice(shimIndex, 0, targetDir);
	env[pathKey] = nextEntries.join(";");
	return targetDir;
}

/**
 * 修复桌面 GUI 进程的 PATH。
 *
 * - Windows: GUI 进程能继承系统/用户 PATH，但 Scoop 安装的 mise 默认只暴露 `scoop\shims`；
 *   解析 `mise.shim` 并把真实 `mise.exe` 目录前置到 `scoop\shims` 之前，避免经过 Scoop shim。
 * - macOS/Linux: 从 Finder/Dock 启动的 GUI 应用不会继承终端 shell 的 PATH，只拿到系统精简
 *   PATH（不含 homebrew 等用户安装路径）；跑一次用户登录交互 shell（`-ilc`）把缺失项追加到
 *   process.env.PATH 末尾。
 *
 * 设计取舍:
 * - macOS/Linux 追加而非前置:保留 RuntimeManager.applyEnv() 注入的托管运行时优先级,不让
 *   homebrew 的 node/python 抢在托管版前面。
 * - 不在 runtimes/manager.ts 的 SYSTEM_PATH_SNAPSHOT 之前注入:那份快照专用于
 *   探测「系统运行时」,保持纯净以免改变运行时探测行为。bash 在用户交互时才执行,
 *   此处修复早于它即可。
 *
 * 幂等:重复调用安全(已存在的路径不会重复追加)。失败静默,不影响启动。
 */
export function fixPath(): void {
	if (process.platform === "win32") {
		try {
			const added = fixWindowsScoopMisePath();
			if (added) log.info("PATH fixed for Windows Scoop mise shim", { added });
		} catch (err) {
			log.warn("fixWindowsScoopMisePath failed", err);
		}
		return;
	}

	const shell = process.env.SHELL || "/bin/zsh";
	try {
		const res = spawnSync(shell, ["-ilc", `printf '%s%s%s' '${MARKER}' "$PATH" '${MARKER}'`], {
			encoding: "utf-8",
			timeout: 5000,
			// 关掉 stdin,避免交互式 shell 阻塞等待输入。
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (res.status !== 0 || !res.stdout) {
			log.warn("login shell PATH probe failed", { shell, status: res.status });
			return;
		}
		const start = res.stdout.indexOf(MARKER);
		const end = res.stdout.indexOf(MARKER, start + MARKER.length);
		if (start === -1 || end === -1 || end <= start) return;
		const resolved = res.stdout.slice(start + MARKER.length, end).trim();
		if (!resolved) return;

		const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
		const existing = (process.env[pathKey] ?? "").split(delimiter).filter(Boolean);
		const seen = new Set(existing);
		const appended = resolved.split(delimiter).filter((p) => p && !seen.has(p));
		if (appended.length === 0) return;

		process.env[pathKey] = [...existing, ...appended].join(delimiter);
		log.info("PATH fixed from login shell", { shell, added: appended });
	} catch (err) {
		log.warn("fixPath failed", err);
	}
}
