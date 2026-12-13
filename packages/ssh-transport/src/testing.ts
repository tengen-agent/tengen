import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createNodeSshProcessRunner } from "./node-process-runner.js";
import type { SshProcessRunner } from "./process-runner.js";
import { formatSshProjectUri } from "./project-uri.js";
import { SshConnection, type SshConnectionOptions } from "./ssh-connection.js";
import type { SshHost } from "./ssh-host.js";

const trackedTempDirs = new Set<string>();
const activeLoopbackChildren = new Set<ChildProcess>();
let exitCleanupRegistered = false;

function ensureExitCleanupRegistered(): void {
	if (exitCleanupRegistered) return;
	exitCleanupRegistered = true;
	process.once("exit", () => {
		for (const child of activeLoopbackChildren) {
			terminateLoopbackChild(child);
		}
		activeLoopbackChildren.clear();
		cleanupLoopbackTempDirs();
	});
}

function terminateLoopbackChild(child: ChildProcess): void {
	if (child.exitCode !== null || child.killed) return;
	if (process.platform === "win32" && child.pid) {
		try {
			spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
		} catch {
			// Best-effort cleanup on process exit.
		}
	}
	try {
		child.kill();
	} catch {
		// Best-effort cleanup on process exit.
	}
}

/** 创建回环测试临时目录并登记到进程退出清理表（尽力清理，不阻断测试退出）。 */
export function createLoopbackTempDir(prefix: string): string {
	ensureExitCleanupRegistered();
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	trackedTempDirs.add(dir);
	return dir;
}

/** 主动清理已登记的回环测试临时目录（正常测试退出时也会自动触发）。 */
export function cleanupLoopbackTempDirs(): void {
	for (const dir of [...trackedTempDirs]) {
		try {
			rmSync(dir, { recursive: true, force: true });
			trackedTempDirs.delete(dir);
		} catch {
			// Windows 上若个别句柄尚未释放则保留，避免影响测试退出码。
		}
	}
}

/**
 * 还原 {@link wrapForLoginShell} 包过的命令串，拿回真正交给 `/bin/sh` 的那条命令行。
 *
 * 只供断言用：测试关心的是「发出去的是哪条命令」，不是它为了过登录 shell 穿了哪层外衣。
 * 认不出的输入原样返回。
 */
export function unwrapLoginShellCommand(remoteCommand: string): string {
	const outer = /^\/bin\/sh -c '((?:[^']|'\\'')*)'$/.exec(remoteCommand);
	if (!outer) return remoteCommand;
	const command = outer[1].replaceAll("'\\''", "'");
	const encoded = /^eval "\$\(printf '([^']*)'\)"$/.exec(command);
	if (!encoded) return command;
	return encoded[1].replace(/%%|\\([0-7]{3})/g, (_match, octal: string | undefined) =>
		octal === undefined ? "%" : String.fromCharCode(Number.parseInt(octal, 8)),
	);
}

/** Map a local fixture to the POSIX path seen by the loopback shell. */
export function toLoopbackRemotePath(localPath: string): string {
	if (process.platform !== "win32") return localPath;
	const drivePath = /^([A-Za-z]):[\\/](.*)$/.exec(localPath);
	if (!drivePath) throw new Error(`Expected an absolute Windows path: ${localPath}`);
	return `/${drivePath[1].toLowerCase()}/${drivePath[2].replaceAll("\\", "/")}`;
}

export function formatLoopbackProjectUri(hostId: string, localPath: string): string {
	return formatSshProjectUri(hostId, toLoopbackRemotePath(localPath));
}

export function resolveWindowsLoopbackShellPath(options: {
	readonly gitPaths: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
	readonly fileExists?: (path: string) => boolean;
}): string | undefined {
	const fileExists = options.fileExists ?? existsSync;
	const env = options.env ?? process.env;
	const candidates: string[] = [];

	for (const gitPath of options.gitPaths) {
		const dir = dirname(gitPath);
		candidates.push(
			resolve(dir, "../bin/sh.exe"),
			resolve(dir, "../usr/bin/sh.exe"),
			resolve(dir, "../../bin/sh.exe"),
			resolve(dir, "../../usr/bin/sh.exe"),
		);
	}

	const roots = [
		env.ProgramFiles,
		env["ProgramFiles(x86)"],
		env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs") : undefined,
	].filter((value): value is string => Boolean(value));
	for (const root of roots) {
		candidates.push(join(root, "Git", "bin", "sh.exe"), join(root, "Git", "usr", "bin", "sh.exe"));
	}
	if (env.SCOOP) {
		candidates.push(join(env.SCOOP, "apps", "git", "current", "bin", "sh.exe"));
	}
	if (env.USERPROFILE) {
		candidates.push(join(env.USERPROFILE, "scoop", "apps", "git", "current", "bin", "sh.exe"));
	}

	const seen = new Set<string>();
	for (const candidate of candidates) {
		const key = candidate.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		if (fileExists(candidate)) return candidate;
	}
	return undefined;
}

function windowsLoopbackShell(): string {
	const result = spawnSync("where.exe", ["git.exe"], { encoding: "utf8" });
	const gitPaths = (result.stdout ?? "").split(/\r?\n/).filter(Boolean);
	const resolved = resolveWindowsLoopbackShellPath({ gitPaths });
	if (resolved) return resolved;
	throw new Error("Git for Windows sh.exe is required for loopback SSH tests");
}

function createSanitizedLoopbackEnv(home: string, loginShell: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		// 剥离宿主 shell 注入钩子（BASH_ENV / ENV），避免回环测试的每条 /bin/sh -c 命令重复执行开发者本机 .bashrc / mise activate。
		if (/^(bash_env|env)$/i.test(key)) continue;
		env[key] = value;
	}
	env.HOME = home;
	env.SHELL = loginShell;
	return env;
}

function createWindowsLoopbackRunner(home: string): SshProcessRunner {
	const shell = windowsLoopbackShell();
	const baseEnv = createSanitizedLoopbackEnv(toLoopbackRemotePath(home), "/bin/sh");
	const wrapper = [
		'const { spawn } = require("node:child_process");',
		'const child = spawn(process.argv[1], ["-c", process.argv[2]], { stdio: ["pipe", "pipe", "pipe"] });',
		"process.stdin.pipe(child.stdin);",
		"child.stdout.pipe(process.stdout);",
		"child.stderr.pipe(process.stderr);",
		'child.on("error", () => { process.exitCode = 1; });',
		'child.on("close", (code) => { process.exitCode = code ?? 1; });',
	].join("\n");
	return {
		run: (invocation) =>
			new Promise((resolveRun, rejectRun) => {
				if (invocation.signal?.aborted) {
					resolveRun({ exitCode: null, stdout: new Uint8Array(), stderr: "", aborted: true });
					return;
				}
				const command = invocation.argv.at(-1) ?? "";
				// A wrapper keeps a stable Windows PID for cancellable commands. Ordinary
				// file operations use sh directly to avoid starting Node for every stat.
				const needsWrapper = invocation.signal !== undefined || invocation.timeoutMs !== undefined;
				const child = spawn(
					needsWrapper ? process.execPath : shell,
					needsWrapper ? ["-e", wrapper, shell, command] : ["-c", command],
					{
						env: { ...baseEnv, ...invocation.env },
						stdio: ["pipe", "pipe", "pipe"],
					},
				);
				ensureExitCleanupRegistered();
				activeLoopbackChildren.add(child);
				const stdout: Buffer[] = [];
				const stderr: Buffer[] = [];
				let aborted = false;
				let timedOut = false;
				const stop = (timeout: boolean): void => {
					if (child.exitCode !== null || child.killed) return;
					aborted = true;
					timedOut = timeout;
					// Git Bash children inherit the pipe handles. Killing only sh.exe leaves a
					// sleeping grandchild alive and prevents the SSH channel from closing.
					if (child.pid) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
					child.kill();
				};
				const timer =
					invocation.timeoutMs === undefined ? undefined : setTimeout(() => stop(true), invocation.timeoutMs);
				timer?.unref();
				const onAbort = (): void => stop(false);
				invocation.signal?.addEventListener("abort", onAbort, { once: true });
				child.stdout.on("data", (chunk: Buffer) => {
					if (invocation.onStdout) invocation.onStdout(chunk);
					else stdout.push(chunk);
				});
				child.stderr.on("data", (chunk: Buffer) => {
					invocation.onStderr?.(chunk);
					stderr.push(chunk);
				});
				child.once("error", (error) => {
					activeLoopbackChildren.delete(child);
					rejectRun(error);
				});
				child.once("close", (exitCode) => {
					activeLoopbackChildren.delete(child);
					if (timer) clearTimeout(timer);
					invocation.signal?.removeEventListener("abort", onAbort);
					resolveRun({
						exitCode,
						stdout: Buffer.concat(stdout),
						stderr: Buffer.concat(stderr).toString("utf8"),
						aborted,
						timedOut,
					});
				});
				child.stdin.on("error", () => {});
				child.stdin.end(invocation.stdin);
			}),
	};
}

/**
 * 一条「连到本机」的 SSH 连接，不需要 sshd。仅供测试使用。
 *
 * 顶替 `ssh` 的脚本只认最后一个参数并把它交给 `/bin/sh -c`——这正是 sshd 对远端命令做的
 * 事。于是「远端」就是本机的一个临时目录，命令构造、两层引用、字节往返与退出码都跑在真实
 * shell 上：测试证明的是功能真的可用，而不是我们拼出了预期的字符串、调用了自己写的 mock。
 * 它已经抓出过 BSD stat 不解释 `\t` 这类只有真跑才会暴露的问题。
 */
export function createLoopbackSshConnection(
	hostId = "loopback",
	options: Pick<SshConnectionOptions, "helper"> & {
		/**
		 * 「远端」账号的登录 shell。sshd 用它解释整条远端命令串，并把它放进 `SHELL`；
		 * 缺省 `/bin/sh`。用来证明命令在 csh、fish 这类非 POSIX 登录 shell 下照样能跑。
		 */
		readonly loginShell?: string;
	} = {},
): SshConnection {
	const { loginShell = "/bin/sh", ...connectionOptions } = options;
	const directory = createLoopbackTempDir("tengen-loopback-ssh-");
	// 「远端」有自己的家目录：helper 会往 ~/.cache 里装东西，不能装进开发者真实的家目录。
	const home = join(directory, "home");
	mkdirSync(home);
	const fakeSsh = join(directory, "ssh");
	// sshd 为每条无 pty 的会话调用 setsid()；远端命令的「整组终止」依赖这一点。回环里用 perl
	// 补上同样的一步，否则命令会落在测试运行器自己的进程组里。没有 perl 时不建新会话——
	// 终止逻辑自带保险，只会退化为杀单个进程，不会误伤。
	writeFileSync(
		fakeSsh,
		[
			"#!/bin/sh",
			"for last; do :; done",
			"if command -v perl >/dev/null 2>&1; then",
			`  exec perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' ${loginShell} -c "$last"`,
			"fi",
			`exec ${loginShell} -c "$last"`,
			"",
		].join("\n"),
	);
	chmodSync(fakeSsh, 0o755);
	const host: SshHost = { id: hostId, label: hostId, target: hostId, source: "manual" };
	return new SshConnection(host, {
		// Windows cannot spawn a shebang script directly. Git Bash provides the POSIX shell
		// used by the remote host while the runner still executes the assembled SSH command.
		runner:
			process.platform === "win32"
				? createWindowsLoopbackRunner(home)
				: createNodeSshProcessRunner({
						sshBinary: fakeSsh,
						baseEnv: createSanitizedLoopbackEnv(home, loginShell),
					}),
		controlPath: join(directory, "cp"),
		...connectionOptions,
	});
}

let builtHelper: string | undefined | null = null;

export interface SshHelperBuildResult {
	readonly status: number | null;
	readonly error?: NodeJS.ErrnoException;
	readonly stderr?: string | Buffer;
}

/**
 * 区分「本机确实未安装 Go」与「Go 存在但 helper 编译失败 / Linux CI 缺少 Go」：
 * 编译失败绝不静默退化为 undefined，避免整组 helper 端到端测试被无声跳过。
 */
export function resolveSshHelperBuildOutcome(
	result: SshHelperBuildResult,
	outputPath: string,
	options: { readonly isCi?: boolean; readonly platform?: NodeJS.Platform } = {},
): string | undefined {
	if (result.status === 0) return outputPath;
	const isCi = options.isCi ?? Boolean(process.env.CI);
	const platform = options.platform ?? process.platform;
	if (result.error?.code === "ENOENT") {
		if (isCi && platform === "linux") {
			throw new Error("Go toolchain (`go`) is required on Linux CI to run ssh-helper loopback tests.");
		}
		return undefined;
	}
	const detail =
		(typeof result.stderr === "string" ? result.stderr : result.stderr?.toString("utf8"))?.trim() ||
		result.error?.message ||
		`exit code ${result.status ?? "unknown"}`;
	throw new Error(`Failed to build tengen-ssh-helper for tests: ${detail}`);
}

/**
 * 编译一份本机平台的远端 helper 供端到端测试使用；Windows 宿主直接返回 undefined（远端 helper
 * 仅面向 Linux/macOS POSIX 宿主，使用 `Setsid` / `syscall.Kill`），本机未装 Go 时也返回 undefined。
 * Linux CI 缺 Go 或 POSIX 下 Go 编译出错时直接抛出，不静默跳过。同一进程内只编一次。
 */
export function buildSshHelperForTests(): string | undefined {
	if (builtHelper !== null) return builtHelper;
	if (process.platform === "win32") {
		builtHelper = undefined;
		return builtHelper;
	}
	const source = resolve(dirname(fileURLToPath(import.meta.url)), "../../../apps/ssh-helper");
	const buildDir = createLoopbackTempDir("tengen-helper-build-");
	const output = join(buildDir, "tengen-ssh-helper");
	const result = spawnSync("go", ["build", "-o", output, "./cmd/tengen-ssh-helper"], {
		cwd: source,
		env: { ...process.env, CGO_ENABLED: "0" },
		encoding: "utf8",
	});
	builtHelper = resolveSshHelperBuildOutcome(result, output);
	return builtHelper;
}
