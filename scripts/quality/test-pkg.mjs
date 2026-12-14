/**
 * Run tests for one or more packages by short name.
 *
 * Usage:
 *   pnpm run test:pkg ai
 *   pnpm run test:pkg coding-agent ecosystem-adapter
 *   pnpm run test:pkg --list
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fail, formatElapsedTime, ok, packageHasTestScript, repoRoot, runPnpm } from "./lib.mjs";
import { buildableTestDependencies, PACKAGE_DIRS, TESTABLE_PACKAGES } from "./test-impact-workspaces.mjs";

const args = process.argv.slice(2).filter((a) => a !== "--");
const runAll = args.includes("--all");

if (args.includes("--list") || args.includes("-l") || (args.length === 0 && !runAll)) {
	console.log("Testable packages:");
	for (const [name, dir] of Object.entries(TESTABLE_PACKAGES)) {
		console.log(`  ${name.padEnd(22)} ${dir}`);
	}
	console.log("\nUsage: pnpm run test:pkg <name> [name...]");
	if (args.length === 0) process.exit(args.includes("--list") || args.includes("-l") ? 0 : 1);
	process.exit(0);
}

const names = runAll ? Object.keys(TESTABLE_PACKAGES) : args.filter((a) => !a.startsWith("-"));
let failed = 0;
const startedAt = performance.now();
const results = [];

const buildDependencies = buildableTestDependencies(names);
if (buildDependencies.length > 0) {
	const buildStartedAt = performance.now();
	ok(`[test:pkg] building workspace dependencies: ${buildDependencies.join(", ")}`);
	const buildCode = runPnpm([
		"exec",
		"turbo",
		"run",
		"build",
		"--summarize",
		...buildDependencies.map((packageName) => `--filter=${packageName}`),
	]);
	if (buildCode !== 0) process.exit(buildCode);
	ok(`[test:pkg] workspace dependencies built in ${formatElapsedTime(performance.now() - buildStartedAt)}`);
}

for (const name of names) {
	const dir = TESTABLE_PACKAGES[name] || PACKAGE_DIRS[name];
	if (!dir) {
		fail(`[test:pkg] unknown package "${name}". Use --list.`);
		failed = 1;
		continue;
	}
	const abs = join(repoRoot, dir);
	if (!existsSync(abs)) {
		fail(`[test:pkg] missing directory ${dir}`);
		failed = 1;
		continue;
	}
	if (!packageHasTestScript(dir)) {
		fail(`[test:pkg] ${name} (${dir}) has no "test" script`);
		failed = 1;
		continue;
	}
	ok(`[test:pkg] ${name} → ${dir}`);
	const packageStartedAt = performance.now();
	const code = runPnpm(["run", "test"], { cwd: abs });
	const elapsedMs = performance.now() - packageStartedAt;
	results.push({ name, code, elapsedMs });
	ok(`[test:pkg] ${name} ${code === 0 ? "passed" : "failed"} in ${formatElapsedTime(elapsedMs)}`);
	if (code !== 0) failed = code;
}

if (results.length > 0) {
	console.log("[test:pkg] duration summary (slowest first)");
	for (const result of [...results].sort((left, right) => right.elapsedMs - left.elapsedMs)) {
		console.log(
			`  ${result.name.padEnd(28)} ${formatElapsedTime(result.elapsedMs).padStart(8)}  ${result.code === 0 ? "passed" : "failed"}`,
		);
	}
	console.log(`[test:pkg] total ${formatElapsedTime(performance.now() - startedAt)}`);
}

process.exit(failed);
