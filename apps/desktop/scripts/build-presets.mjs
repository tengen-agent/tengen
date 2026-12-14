// 构建全部预置插件（packages/plugins/presets/*），生成统一 zip 制品，再解压到
// Desktop 开发 staging。运行时不直接读取 preset 源码目录（ADR-0024）。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { availableParallelism as getAvailableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePnpmCommand } from "../../../scripts/quality/lib.mjs";
import { loadBuildEnv } from "./load-build-env.mjs";
import {
	devSystemPluginsDir,
	isSystemPluginStaged,
	presetsDir,
	resolveSystemPluginSelection,
	stageSystemPluginsFromArchives,
} from "./stage-system-plugins.mjs";

const desktopAppDir = join(import.meta.dirname, "..");
const monorepoRoot = join(desktopAppDir, "..", "..");
const monorepoPackagesDir = join(monorepoRoot, "packages");
const pluginsDir = dirname(presetsDir);
const cachePath = join(desktopAppDir, ".desktop-dev", "preset-build-cache.json");
const ignoredDirectoryNames = new Set(["dist", "node_modules", "release"]);

export function shouldSkipWorkspaceInstall(options) {
	const { cacheInstallHash, installHash, workspaceNodeModulesReady } = options;
	// 仅在调用方省略 `ci` 键时读取宿主 process.env.CI；显式传入 `ci: undefined` 视为非 CI。
	const ci = Object.hasOwn(options, "ci") ? options.ci : process.env.CI;
	if (!workspaceNodeModulesReady) return false;
	if (cacheInstallHash === installHash) return true;
	// CI 工作流前置已执行冻结安装，不再对已就绪的 node_modules 重复跑第二次 pnpm install，
	// 避免 Windows isolated linker 重入导致依赖链异常或额外耗时。
	return ci === true || ci === "true" || ci === "1";
}

export function resolvePresetBuildConcurrency(options = {}) {
	const { platform = process.platform, availableParallelism = getAvailableParallelism() } = options;
	// 仅在调用方省略 `envConcurrency` 键时读取宿主环境变量；显式传入 `undefined` 不得被宿主覆盖。
	const envConcurrency = Object.hasOwn(options, "envConcurrency")
		? options.envConcurrency
		: process.env.TENGEN_PRESET_BUILD_CONCURRENCY;
	if (envConcurrency !== undefined && envConcurrency !== "") {
		const parsed = Number.parseInt(String(envConcurrency), 10);
		if (Number.isFinite(parsed) && parsed >= 1) return parsed;
	}
	const safeParallelism = Number.isFinite(availableParallelism) && availableParallelism >= 1 ? availableParallelism : 1;
	// Windows（尤其是 ARM64 CI）同时拉起十余个 Vite/Rollup/Tailwind 进程容易触发句柄与 NTFS 争用，
	// 限制并发度既避免解析抖动，也减少构建尾部孤儿进程竞争。
	const cap = platform === "win32" ? 2 : 4;
	return Math.max(1, Math.min(cap, safeParallelism));
}

export async function runPresetBuilds(entries, buildEntry, concurrency = resolvePresetBuildConcurrency()) {
	if (entries.length === 0) return;
	const workerCount = Math.max(1, Math.min(concurrency, entries.length));
	const controller = new AbortController();
	let nextIndex = 0;
	let firstError = null;

	const worker = async () => {
		while (!controller.signal.aborted) {
			const currentIndex = nextIndex;
			nextIndex += 1;
			if (currentIndex >= entries.length) return;
			try {
				await buildEntry(entries[currentIndex], controller.signal);
			} catch (error) {
				if (firstError === null) {
					firstError = error;
					controller.abort();
				}
				return;
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	if (firstError !== null) throw firstError;
}

async function readCache() {
	try {
		const cache = JSON.parse(await readFile(cachePath, "utf8"));
		return cache.version === 1 ? cache : { version: 1, installHash: "", presets: {} };
	} catch {
		return { version: 1, installHash: "", presets: {} };
	}
}

async function writeCache(cache) {
	await mkdir(dirname(cachePath), { recursive: true });
	const tempPath = `${cachePath}.${process.pid}.tmp`;
	await writeFile(tempPath, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
	await rm(cachePath, { force: true });
	await rename(tempPath, cachePath);
}

async function hashDirectory(hash, rootDir, currentDir = rootDir) {
	const entries = await readdir(currentDir, { withFileTypes: true });
	entries.sort((left, right) => left.name.localeCompare(right.name));
	for (const entry of entries) {
		if (entry.isDirectory() && ignoredDirectoryNames.has(entry.name)) continue;

		const fullPath = join(currentDir, entry.name);
		hash.update(relative(rootDir, fullPath).replaceAll("\\", "/"));
		if (entry.isDirectory()) {
			await hashDirectory(hash, rootDir, fullPath);
		} else if (entry.isSymbolicLink()) {
			hash.update(await readlink(fullPath));
		} else if (entry.isFile()) {
			hash.update(await readFile(fullPath));
		}
	}
}

async function hashFiles(paths) {
	const hash = createHash("sha256");
	for (const path of paths) {
		hash.update(relative(monorepoRoot, path).replaceAll("\\", "/"));
		hash.update(await readFile(path));
	}
	return hash.digest("hex");
}

async function readJson(path) {
	return JSON.parse(await readFile(path, "utf8"));
}

async function discoverSiblingWorkspacePackages() {
	const packages = new Map();
	const entries = await readdir(monorepoPackagesDir, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const packageDir = join(monorepoPackagesDir, entry.name);
		const packageJsonPath = join(packageDir, "package.json");
		if (!existsSync(packageJsonPath)) continue;
		const packageJson = await readJson(packageJsonPath);
		if (typeof packageJson.name === "string") {
			packages.set(packageJson.name, packageDir);
		}
	}
	return packages;
}

function workspaceDependencyNames(packageJson) {
	const sections = [
		packageJson.dependencies,
		packageJson.devDependencies,
		packageJson.peerDependencies,
		packageJson.optionalDependencies,
	];
	const names = [];
	for (const section of sections) {
		if (section === null || typeof section !== "object") continue;
		for (const [dependencyName, specifier] of Object.entries(section)) {
			if (typeof specifier !== "string") continue;
			// 本地 workspace/link/file 依赖的源码变更都要使插件构建缓存失效。
			if (
				specifier.startsWith("workspace:") ||
				specifier.startsWith("link:") ||
				specifier.startsWith("file:")
			) {
				names.push(dependencyName);
			}
		}
	}
	return names;
}

async function hashPlugin(name, toolingHash, siblingWorkspacePackages) {
	const pluginDir = join(presetsDir, name);
	const packageJson = await readJson(join(pluginDir, "package.json"));
	const hash = createHash("sha256");
	hash.update(toolingHash);
	await hashDirectory(hash, pluginDir);
	for (const dependencyName of workspaceDependencyNames(packageJson).sort()) {
		const packageDir = siblingWorkspacePackages.get(dependencyName);
		if (!packageDir) continue;
		hash.update(dependencyName);
		await hashDirectory(hash, packageDir);
	}
	return hash.digest("hex");
}

export function runPresetPnpm(args, cwd, label, signal) {
	return new Promise((resolvePromise, reject) => {
		if (signal?.aborted) {
			resolvePromise();
			return;
		}
		console.log(`[build-presets] ${label} …`);
		const invocation = resolvePnpmCommand(args);
		const child = spawn(invocation.command, invocation.args, { cwd, stdio: "inherit" });
		const onAbort = () => {
			if (!child.killed) child.kill();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.once("error", (error) => {
			signal?.removeEventListener("abort", onAbort);
			reject(error);
		});
		child.once("exit", (code, exitSignal) => {
			signal?.removeEventListener("abort", onAbort);
			if (code === 0 || signal?.aborted) {
				resolvePromise();
				return;
			}
			reject(new Error(`${label}失败（code=${code ?? "null"}, signal=${exitSignal ?? "null"}）`));
		});
	});
}

async function main() {
	// 在读取 TENGEN_TENANT 等构建期变量前，从 .env.<mode>/.env 注入（命令行内联优先）。
	loadBuildEnv();

	if (!existsSync(presetsDir)) {
		console.log(`[build-presets] 无 presets 目录，跳过：${presetsDir}`);
		return;
	}

	const allEntries = (await readdir(presetsDir, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && existsSync(join(presetsDir, entry.name, "package.json")))
		.map((entry) => entry.name)
		.sort();

	if (allEntries.length === 0) {
		console.log("[build-presets] presets 目录为空，跳过");
		return;
	}

	// 按 profile + 租户筛选要构建/staging 的插件。
	const selection = resolveSystemPluginSelection();
	const entries = selection.pluginIds
		? allEntries.filter((name) => selection.pluginIds.has(name))
		: allEntries;
	console.log(
		`[build-presets] profile=${selection.profile ?? "(未配置)"}，租户=${selection.name ?? "(未配置)"}，构建 ${entries.length}/${allEntries.length} 个插件：${entries.join(", ") || "(无)"}`,
	);

	if (entries.length === 0) {
		console.log("[build-presets] 当前租户无匹配插件，跳过");
		return;
	}

	const cache = await readCache();
	const installHash = await hashFiles([join(monorepoRoot, "package.json"), join(monorepoRoot, "pnpm-lock.yaml"), join(monorepoRoot, "pnpm-workspace.yaml")]);
	const workspaceNodeModulesDirs = [
		join(monorepoRoot, "node_modules"),
		...["plugin-sdk", "plugin-vite", "plugin-cli"].map((name) => join(pluginsDir, name, "node_modules")),
		...entries.map((name) => join(presetsDir, name, "node_modules")),
	];
	const workspaceNodeModulesReady = workspaceNodeModulesDirs.every((dir) => existsSync(dir));
	if (
		shouldSkipWorkspaceInstall({
			cacheInstallHash: cache.installHash,
			installHash,
			workspaceNodeModulesReady,
		})
	) {
		const reason = cache.installHash === installHash ? "无变更" : "CI 已完成依赖安装";
		console.log(`[build-presets] 跳过根 workspace 依赖安装（${reason}）`);
	} else {
		await runPresetPnpm(["install", "--frozen-lockfile"], monorepoRoot, "安装根 workspace 依赖");
		cache.installHash = installHash;
		await writeCache(cache);
	}

	if (process.env.TENGEN_SKIP_PLUGIN_TOOLING_BUILD === "1") {
		console.log("[build-presets] 插件工具包已由 workspace 前置构建完成，跳过");
	} else {
		for (const name of ["plugin-sdk", "plugin-vite", "plugin-cli"]) {
			await runPresetPnpm(["run", "build"], join(pluginsDir, name), `构建插件工具包 ${name}`);
		}
	}

	const toolingHash = createHash("sha256");
	for (const name of ["plugin-sdk", "plugin-vite", "plugin-cli"]) {
		toolingHash.update(name);
		await hashDirectory(toolingHash, join(pluginsDir, name, "dist"));
	}
	const sharedBuildHash = toolingHash.digest("hex");
	const siblingWorkspacePackages = await discoverSiblingWorkspacePackages();
	const nextPresetHashes = {};
	const changedEntries = [];

	for (const name of entries) {
		const hash = await hashPlugin(name, sharedBuildHash, siblingWorkspacePackages);
		nextPresetHashes[name] = hash;
		const manifest = JSON.parse(await readFile(join(presetsDir, name, "plugin.json"), "utf8"));
		const archivePath = join(presetsDir, name, "release", `${manifest.id}-${manifest.version}.tengenpkg`);
		if (cache.presets?.[name] !== hash || !existsSync(archivePath)) {
			changedEntries.push(name);
		} else {
			console.log(`[build-presets] 跳过 ${name}（无变更）`);
		}
	}

	await runPresetBuilds(
		changedEntries,
		(name, signal) => runPresetPnpm(["run", "build"], join(presetsDir, name), `构建 ${name}`, signal),
		resolvePresetBuildConcurrency(),
	);

	const pluginsToStage = new Set(changedEntries);
	for (const name of entries) {
		if (!isSystemPluginStaged(devSystemPluginsDir, name)) {
			pluginsToStage.add(name);
		}
	}

	stageSystemPluginsFromArchives(devSystemPluginsDir, "build-presets", {
		pluginIds: pluginsToStage,
		keepPluginIds: entries,
		preserveTarget: true,
	});

	// 仅更新本租户插件的缓存哈希，保留其他租户已缓存的条目，避免切换租户时全量重建。
	cache.presets = { ...cache.presets, ...nextPresetHashes };
	await writeCache(cache);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
