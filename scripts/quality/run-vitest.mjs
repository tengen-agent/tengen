/**
 * Run Vitest with a supported Node.js runtime.
 *
 * Keep independent projects on their own Vitest installation while pinning
 * the same Node version for every worker on all platforms.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..", "..");
// 优先使用当前目录自身的 vitest，使独立依赖目录（如 apps/remote-relay）无需安装根 node_modules 也可运行测试。
const localVitestEntry = join(process.cwd(), "node_modules", "vitest", "vitest.mjs");
const rootVitestEntry = join(repoRoot, "node_modules", "vitest", "vitest.mjs");
const vitestEntry = existsSync(localVitestEntry) ? localVitestEntry : rootVitestEntry;
const requiredNode = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).engines.node;

function versionOf(command) {
	try {
		const output = execFileSync(command, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		return output.trim().replace(/^v/, "");
	} catch {
		return undefined;
	}
}

function candidateNodeCommands() {
	if (process.env.TENGEN_TEST_NODE) return [process.env.TENGEN_TEST_NODE];
	const candidates = ["node"];
	if (process.platform === "win32") {
		if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, "nodejs", "node.exe"));
		if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, "Programs", "nodejs", "node.exe"));
	} else {
		candidates.push("/usr/local/bin/node", "/usr/bin/node");
	}
	return candidates;
}

function findNode() {
	for (const candidate of candidateNodeCommands()) {
		if (candidate !== "node" && !existsSync(candidate)) continue;
		if (versionOf(candidate) === requiredNode) return candidate;
	}
	throw new Error(
		`Vitest requires Node.js ${requiredNode}. Run mise install and mise exec -- pnpm run test, ` +
			"or set TENGEN_TEST_NODE to the absolute path of the matching node executable.",
	);
}

if (!existsSync(vitestEntry)) {
	throw new Error(`Vitest entry was not found at ${vitestEntry}. Run pnpm install first.`);
}

const result = spawnSync(findNode(), [vitestEntry, ...process.argv.slice(2)], {
	cwd: process.cwd(),
	env: {
		...process.env,
		// Vitest 5 会在配置变化时清空文件转换缓存；隔离工作区，避免并发测试互删。
		VITEST_FS_MODULE_CACHE_PATH:
			process.env.VITEST_FS_MODULE_CACHE_PATH ?? join(process.cwd(), "node_modules", ".vitest-cache"),
	},
	stdio: "inherit",
	shell: false,
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
