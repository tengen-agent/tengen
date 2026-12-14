/**
 * Shared helpers for quality-gate scripts.
 * Keep these dependency-free (Node built-ins only).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = process.cwd();

export function fail(message) {
	console.error(message);
	process.exitCode = 1;
}

export function ok(message) {
	console.log(message);
}

export function formatElapsedTime(milliseconds) {
	if (!Number.isFinite(milliseconds) || milliseconds < 0) {
		throw new Error("elapsed time must be a non-negative finite number");
	}
	return milliseconds < 1000 ? `${Math.round(milliseconds)}ms` : `${(milliseconds / 1000).toFixed(1)}s`;
}

export function git(args, { allowFail = false } = {}) {
	const result = spawnSync("git", args, {
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		shell: false,
	});
	if (result.status !== 0 && !allowFail) {
		const err = (result.stderr || result.stdout || "").trim();
		throw new Error(`git ${args.join(" ")} failed: ${err || `exit ${result.status}`}`);
	}
	return (result.stdout || "").trim();
}

export function stagedFiles(gitImpl = git) {
	const out = gitImpl(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], { allowFail: true });
	if (!out) return [];
	return out.split("\0").filter(Boolean);
}

export function changedFiles(baseRef = "origin/dev", gitImpl = git) {
	const mergeBase = gitImpl(["merge-base", "HEAD", baseRef]);
	const committed = gitImpl(["diff", "--name-only", "-z", `${mergeBase}...HEAD`]);
	const workingTree = gitImpl(["diff", "--name-only", "-z", "HEAD"]);
	const untracked = gitImpl(["ls-files", "--others", "--exclude-standard", "-z"]);

	return [committed, workingTree, untracked]
		.flatMap((output) => output.split("\0"))
		.filter(Boolean)
		.filter((file, index, files) => files.indexOf(file) === index)
		.sort();
}

export function parseBaseArgs(args, defaultBase = "origin/dev") {
	let base = defaultBase;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--base") {
			const value = args[i + 1];
			if (!value || value.startsWith("--")) throw new Error("--base requires a git ref");
			base = value;
			i += 1;
			continue;
		}
		if (arg.startsWith("--base=")) {
			base = arg.slice("--base=".length);
			if (!base) throw new Error("--base requires a git ref");
			continue;
		}
		throw new Error(`unknown argument: ${arg}`);
	}
	return { base };
}

export function normalizeRepoPath(input, root = repoRoot) {
	if (typeof input !== "string" || input.length === 0) throw new Error("file path must be non-empty");
	const absolute = resolve(root, input.replaceAll("\\", sep));
	const relativePath = relative(root, absolute);
	if (
		relativePath === "" ||
		relativePath.startsWith(`..${sep}`) ||
		relativePath === ".." ||
		isAbsolute(relativePath)
	) {
		throw new Error(`file path must stay inside the repository: ${input}`);
	}
	return toPosix(relativePath);
}

/** Parse a Git base plus optional task-owned files for changed-file quality commands. */
export function parseFileSelectionArgs(args, defaultBase = "origin/dev", root = repoRoot) {
	let base = defaultBase;
	const files = [];
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--") continue;
		if (arg === "--base") {
			const value = args[i + 1];
			if (!value || value.startsWith("--")) throw new Error("--base requires a git ref");
			base = value;
			i += 1;
			continue;
		}
		if (arg.startsWith("--base=")) {
			base = arg.slice("--base=".length);
			if (!base) throw new Error("--base requires a git ref");
			continue;
		}
		if (arg === "--file") {
			const value = args[i + 1];
			if (!value || value.startsWith("--")) throw new Error("--file requires a repository path");
			files.push(normalizeRepoPath(value, root));
			i += 1;
			continue;
		}
		if (arg.startsWith("--file=")) {
			files.push(normalizeRepoPath(arg.slice("--file=".length), root));
			continue;
		}
		if (arg.startsWith("--")) throw new Error(`unknown argument: ${arg}`);
		files.push(normalizeRepoPath(arg, root));
	}
	return { base, files: [...new Set(files)].sort() };
}

export function walkFiles(dir, { extensions = [".ts", ".tsx", ".js", ".mjs", ".cjs"] } = {}) {
	const results = [];
	if (!existsSync(dir)) return results;

	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop();
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				// generated / vendor trees — never scan for quality guards
				if (
					entry.name === "node_modules" ||
					entry.name === "dist" ||
					entry.name === ".git" ||
					entry.name === ".next" ||
					entry.name === "coverage" ||
					entry.name === "out" ||
					entry.name === "build" ||
					entry.name === ".turbo" ||
					entry.name === ".cache" ||
					entry.name === "release" ||
					entry.name === "releases"
				) {
					continue;
				}
				stack.push(full);
				continue;
			}
			if (extensions.some((ext) => entry.name.endsWith(ext))) {
				results.push(full);
			}
		}
	}
	return results;
}

export function readText(filePath) {
	return readFileSync(filePath, "utf8");
}

export function toPosix(p) {
	return p.split(sep).join("/");
}

export function rel(filePath) {
	return toPosix(relative(repoRoot, filePath));
}

// Windows 的 PATH 可能只含 .cmd，不能直接 spawn；优先复用当前 pnpm 的真实入口。
export function resolvePnpmCommand(args, launcher = process.env.npm_execpath) {
	if (launcher && isAbsolute(launcher)) {
		const name = basename(launcher);
		if (/^pnpm(?:\.exe)?$/iu.test(name)) return { command: launcher, args };
		if (/^pnpm\.[cm]?js$/iu.test(name)) return { command: process.execPath, args: [launcher, ...args] };
	}
	return { command: "pnpm", args };
}

export function runCommand(command, args, { cwd = repoRoot, env } = {}) {
	const invocation = command === "pnpm" ? resolvePnpmCommand(args) : { command, args };
	const result = spawnSync(invocation.command, invocation.args, {
		cwd,
		env: env ? { ...process.env, ...env } : process.env,
		stdio: "inherit",
		shell: false,
	});
	if (result.error) console.error(result.error.message);
	return result.status ?? 1;
}

export function runPnpm(args, options) {
	return runCommand("pnpm", args, options);
}

export function packageHasTestScript(pkgDir) {
	const pj = join(repoRoot, pkgDir, "package.json");
	if (!existsSync(pj)) return false;
	try {
		const json = JSON.parse(readFileSync(pj, "utf8"));
		return Boolean(json.scripts?.test);
	} catch {
		return false;
	}
}

export function fileSize(filePath) {
	try {
		return statSync(filePath).size;
	} catch {
		return 0;
	}
}

export function isBinaryLike(filePath) {
	const lower = filePath.toLowerCase();
	return (
		lower.endsWith(".png") ||
		lower.endsWith(".jpg") ||
		lower.endsWith(".jpeg") ||
		lower.endsWith(".gif") ||
		lower.endsWith(".webp") ||
		lower.endsWith(".ico") ||
		lower.endsWith(".woff") ||
		lower.endsWith(".woff2") ||
		lower.endsWith(".ttf") ||
		lower.endsWith(".eot") ||
		lower.endsWith(".zip") ||
		lower.endsWith(".gz") ||
		lower.endsWith(".7z") ||
		lower.endsWith(".exe") ||
		lower.endsWith(".dll") ||
		lower.endsWith(".node") ||
		lower.endsWith(".wasm") ||
		lower.endsWith(".mp4") ||
		lower.endsWith(".mp3") ||
		lower.endsWith(".pdf")
	);
}

export function isDirectRun(moduleUrl, argv = process.argv) {
	if (!argv[1]) return false;
	return resolve(argv[1]) === fileURLToPath(moduleUrl);
}
