import { spawn } from "node:child_process";
import { resolve } from "node:path";

// 安装前执行，不能间接加载解析工作区的 YAML 依赖。
const DEFAULT_MAX_ATTEMPTS = 3;

function resolveInstallCwd(options) {
	if (options.cwd) return options.cwd;
	const env = options.env ?? process.env;
	const baseCwd = options.baseCwd ?? process.cwd();
	const configuredDir = env.CI_INSTALL_WORKING_DIRECTORY?.trim();
	return configuredDir ? resolve(baseCwd, configuredDir) : baseCwd;
}

function runInheritedCommand(command, args, cwd) {
	return new Promise((resolve, reject) => {
		// Windows 的安装动作可能只提供 pnpm.cmd。命令与参数均为下方固定常量，工作目录不参与命令拼接。
		const child =
			process.platform === "win32"
				? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command, ...args], { cwd, stdio: "inherit" })
				: spawn(command, args, { cwd, stdio: "inherit" });
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
	});
}

function wait(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function installCiDependencies(options = {}) {
	const cwd = resolveInstallCwd(options);
	const runCommand = options.runCommand ?? runInheritedCommand;
	const delay = options.delay ?? wait;
	const log = options.log ?? console.log;
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		log(`Installing pnpm dependencies (attempt ${attempt}/${maxAttempts})`);
		// pnpm 12 的 --force 重新物化安装中断的依赖，不清空同一 runner 上其他项目共用的 store。
		const args = ["install", "--frozen-lockfile"];
		if (attempt > 1) args.push("--force");
		const exitCode = await runCommand("pnpm", args, cwd);
		if (exitCode === 0) return;
		if (attempt === maxAttempts) {
			throw new Error(`pnpm dependency installation failed after ${maxAttempts} attempts (exit ${exitCode}).`);
		}
		log(`::warning::pnpm install failed (exit ${exitCode}); retrying with a forced relink.`);
		await delay(attempt * 2_000);
	}
}

if (import.meta.main) {
	installCiDependencies().catch((error) => {
		console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
