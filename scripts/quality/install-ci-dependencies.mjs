import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDirectRun } from "./lib.mjs";

const DEFAULT_MAX_ATTEMPTS = 3;

function resolveInstallCwd(options = {}) {
	if (options.cwd) return options.cwd;
	const env = options.env ?? process.env;
	const baseCwd = options.baseCwd ?? process.cwd();
	const configuredDir = env.CI_INSTALL_WORKING_DIRECTORY?.trim();
	return configuredDir ? resolve(baseCwd, configuredDir) : baseCwd;
}

function runInheritedCommand(command, args, cwd) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, stdio: "inherit" });
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
	});
}

function removeVirtualStore(virtualStoreDir) {
	return rm(virtualStoreDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
}

function wait(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function installCiDependencies(options = {}) {
	const cwd = resolveInstallCwd(options);
	const runCommand =
		options.runCommand ?? ((command, args, targetCwd) => runInheritedCommand(command, args, targetCwd));
	const cleanVirtualStore = options.cleanVirtualStore ?? removeVirtualStore;
	const delay = options.delay ?? wait;
	const log = options.log ?? console.log;
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	const virtualStoreDir = join(cwd, "node_modules", ".bun");

	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		log(`Installing Bun dependencies (attempt ${attempt}/${maxAttempts})`);
		const exitCode = await runCommand("bun", ["install", "--frozen-lockfile"], cwd);
		if (exitCode === 0) return;

		if (attempt === maxAttempts) {
			throw new Error(`Bun dependency installation failed after ${maxAttempts} attempts.`);
		}

		// 中途失败的 isolated 安装可能在 node_modules/.bun 下残留缺文件或断链的包目录，
		// 直接重试会被 Bun 视为已存在而跳过并退出 0；先清理虚拟存储再从下载缓存重新物化。
		await cleanVirtualStore(virtualStoreDir);

		if (attempt > 1) {
			log("::warning::Bun dependency installation failed repeatedly; clearing the runner cache before retrying.");
			await runCommand("bun", ["pm", "cache", "rm"], cwd);
		} else {
			log("::warning::Bun dependency installation failed; retrying with completed downloads intact.");
		}
		await delay(attempt * 2_000);
	}
}

if (isDirectRun(import.meta.url)) {
	installCiDependencies().catch((error) => {
		console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
