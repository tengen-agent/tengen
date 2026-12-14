import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, copyFile, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@tengen/coding-agent/config";

const execFileAsync = promisify(execFile);

const DEV_CLI_DIR = ".desktop-dev";
const LAUNCHER_SOURCE_NAME = "tengen-dev-cli-launcher.mjs";
const LAUNCHER_BINARY_BASE_NAME = "tengen-dev-cli-launcher";
const TENGEN_CLI_BINARY_BASE_NAME = "tengen-cli-app";
const TENGEN_COMMAND_NAMES = process.platform === "win32" ? ["tengen.exe"] : ["tengen"];
const WINDOWS_LEGACY_TENGEN_COMMAND_NAMES = ["tengen.cmd", "tengen"];

interface DevCliShimOptions {
	appRoot: string;
	electronPath: string;
	mainEntryPath: string;
}

interface DevTengenCliShimOptions {
	appRoot: string;
	cliAppRoot: string;
}

async function isExecutable(path: string): Promise<boolean> {
	try {
		await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function writeFileIfChanged(path: string, content: string): Promise<boolean> {
	try {
		const current = await readFile(path, "utf8");
		if (current === content) return false;
	} catch {
		// Missing or unreadable launcher source: rewrite it below.
	}
	await writeFile(path, content, "utf8");
	return true;
}

async function copyFileIfChanged(sourcePath: string, targetPath: string): Promise<void> {
	try {
		const [sourceStats, targetStats] = await Promise.all([stat(sourcePath), stat(targetPath)]);
		if (sourceStats.size === targetStats.size && sourceStats.mtimeMs <= targetStats.mtimeMs) return;
	} catch {
		// Missing or unreadable target: copy it below.
	}
	await copyFile(sourcePath, targetPath);
}

export function createLauncherSource(options: DevCliShimOptions): string {
	// Use spawn + explicit pipe forwarding instead of spawnSync's "inherit".
	// On Windows, GUI-subsystem children (Electron) inheriting a Go-created
	// stdin pipe handle end up with a stream that Node's readline sees as
	// already closed — the agent-rpc child exits before the handshake byte
	// is ever read. Manual forwarding gives the child a Node-managed pipe
	// it can actually read. Mac/Linux work both ways; we use the same
	// strategy everywhere for consistency.
	return `import { spawn } from "node:child_process";

const electronPath = ${JSON.stringify(options.electronPath)};
const mainEntryPath = ${JSON.stringify(options.mainEntryPath)};
const appRoot = ${JSON.stringify(options.appRoot)};

const child = spawn(electronPath, [mainEntryPath, ...process.argv.slice(2)], {
\tcwd: appRoot,
\tstdio: ["pipe", "pipe", "pipe"],
\twindowsHide: true,
});

child.on("error", (err) => {
\tconsole.error(err.message);
\tprocess.exit(1);
});

// The child may close stdin before its final frame; preserve its exit status on EPIPE.
function reportStreamError(error) {
	if (error.code !== "EPIPE") console.error(error.message);
}
process.stdin.on("error", reportStreamError);
child.stdin.on("error", reportStreamError);
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);

child.on("close", (code, signal) => {
\tprocess.stdin.unpipe(child.stdin);
\tprocess.stdin.pause();
\tprocess.exitCode = code ?? (signal ? 1 : 0);
});
`;
}

function getCurrentPlatformArchId(): string {
	return `${process.platform}-${process.arch}`;
}

function getLauncherBinaryName(): string {
	return process.platform === "win32" ? `${LAUNCHER_BINARY_BASE_NAME}.exe` : LAUNCHER_BINARY_BASE_NAME;
}

function getTengenCliBinaryName(): string {
	return process.platform === "win32" ? `${TENGEN_CLI_BINARY_BASE_NAME}.exe` : TENGEN_CLI_BINARY_BASE_NAME;
}

async function buildDevLauncher(appRoot: string, entry: string, binaryPath: string): Promise<string> {
	// Windows 会复制启动器。嵌入绝对路径而非依赖相邻文件；Base64 避免 -ldflags 拆分含空格的路径。
	const { stdout } = await execFileAsync("node", ["-p", "process.execPath"], { cwd: appRoot, windowsHide: true });
	const node = Buffer.from(stdout.trim()).toString("base64");
	const script = Buffer.from(entry).toString("base64");
	await execFileAsync(
		"go",
		[
			"build",
			"-trimpath",
			"-ldflags",
			`-s -w -X main.devNode=${node} -X main.devEntry=${script}`,
			"-o",
			binaryPath,
			".",
		],
		{
			cwd: join(appRoot, "native", "cli-launcher"),
			windowsHide: true,
		},
	);
	await ensureMacosAdHocSignature(binaryPath);
	await assertExecutable(binaryPath);
	return binaryPath;
}

interface SignatureDependencies {
	readonly platform?: NodeJS.Platform;
	readonly exec?: (file: string, args: readonly string[]) => Promise<unknown>;
}

/**
 * Apple Silicon 会直接终止签名无效的 Mach-O 文件（退出码 137，无任何输出）。
 * 开发构建不需要正式签名，ad-hoc 重签即可运行。已经有效的签名不动，只在校验失败时重签。
 *
 * @returns 是否重新签了名
 */
export async function ensureMacosAdHocSignature(
	binaryPath: string,
	dependencies: SignatureDependencies = {},
): Promise<boolean> {
	if ((dependencies.platform ?? process.platform) !== "darwin") return false;
	const exec = dependencies.exec ?? ((file, args) => execFileAsync(file, [...args]));
	try {
		await exec("codesign", ["--verify", binaryPath]);
		return false;
	} catch {
		// 签名无效（或没有签名）：下面重签。
	}
	try {
		await exec("codesign", ["--force", "--sign", "-", binaryPath]);
	} catch (error) {
		throw new Error(
			`Dev CLI binary has an invalid macOS signature and re-signing failed: ${binaryPath}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	return true;
}

async function assertExecutable(path: string): Promise<void> {
	if (!(await isExecutable(path))) {
		throw new Error(`Dev CLI shim is not executable: ${path}`);
	}
}

export async function ensureDevCliShim(options: DevCliShimOptions): Promise<string> {
	const shimDir = join(options.appRoot, DEV_CLI_DIR, getCurrentPlatformArchId());
	const sourcePath = join(shimDir, LAUNCHER_SOURCE_NAME);
	const binaryPath = join(shimDir, getLauncherBinaryName());

	await mkdir(shimDir, { recursive: true });

	await writeFileIfChanged(sourcePath, createLauncherSource(options));
	return buildDevLauncher(options.appRoot, sourcePath, binaryPath);
}

export async function ensureDevTengenCliShim(options: DevTengenCliShimOptions): Promise<string> {
	const shimDir = join(options.appRoot, DEV_CLI_DIR, getCurrentPlatformArchId());
	const binaryPath = join(shimDir, getTengenCliBinaryName());
	const entry = join(shimDir, "tengen-cli.mjs");
	await mkdir(shimDir, { recursive: true });
	// 其他工作区也参与 CLI 构建，不能只比较 cli-host 自身的时间戳。
	const compileScriptPath = join(options.cliAppRoot, "scripts", "compile-standalone.mjs");
	await execFileAsync("node", [compileScriptPath, "--outfile", entry], {
		cwd: options.appRoot,
		windowsHide: true,
	});
	return buildDevLauncher(options.appRoot, entry, binaryPath);
}

function createTengenCommandShim(tengenCliAppPath: string): string {
	if (process.platform === "win32") {
		return ["@echo off", `"${tengenCliAppPath}" %*`, ""].join("\r\n");
	}

	return ["#!/usr/bin/env sh", `exec "${tengenCliAppPath}" "$@"`, ""].join("\n");
}

async function removeLegacyWindowsCommandShims(binDir: string): Promise<void> {
	if (process.platform !== "win32") return;
	await Promise.all(
		WINDOWS_LEGACY_TENGEN_COMMAND_NAMES.map(async (name) => {
			try {
				await unlink(join(binDir, name));
			} catch {
				// Missing legacy shim is fine.
			}
		}),
	);
}

export async function ensureTengenCommandShim(tengenCliAppPath: string): Promise<string> {
	await assertExecutable(tengenCliAppPath);
	const binDir = join(getAgentDir(), "bin");
	await mkdir(binDir, { recursive: true });
	await removeLegacyWindowsCommandShims(binDir);
	const shimPaths = TENGEN_COMMAND_NAMES.map((name) => join(binDir, name));
	await Promise.all(
		shimPaths.map((shimPath) =>
			process.platform === "win32" && shimPath.endsWith(".exe")
				? copyFileIfChanged(tengenCliAppPath, shimPath)
				: writeFileIfChanged(shimPath, createTengenCommandShim(tengenCliAppPath)),
		),
	);
	for (const shimPath of shimPaths) {
		if (process.platform !== "win32") {
			await access(shimPath, constants.F_OK);
			await chmod(shimPath, 0o755);
		}
		await assertExecutable(shimPath);
	}
	return shimPaths[0];
}
