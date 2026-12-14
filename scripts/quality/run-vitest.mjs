/**
 * Run Vitest with a supported Node.js runtime.
 *
 * Bun on Windows cannot host Vitest workers: the default forks pool dies with
 * `File URL path must be an absolute path`, and threads/vmThreads die with
 * `port.addListener is not a function`. Launch Vitest through this script
 * (or a package `test` script that calls it) so workers inherit Node, not Bun.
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
		`Vitest requires Node.js ${requiredNode}. Run mise install and mise exec -- bun run test, ` +
			"or set TENGEN_TEST_NODE to the absolute path of the matching node executable.",
	);
}

if (!existsSync(vitestEntry)) {
	throw new Error(`Vitest entry was not found at ${vitestEntry}. Run bun install first.`);
}

const result = spawnSync(findNode(), [vitestEntry, ...process.argv.slice(2)], {
	cwd: process.cwd(),
	env: process.env,
	stdio: "inherit",
	shell: false,
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
