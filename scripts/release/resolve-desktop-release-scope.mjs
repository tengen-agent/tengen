import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopVersion } from "./release-notes.mjs";

const DEFAULT_BRANCH = "main";
const DEFAULT_REMOTE = "origin";

function runGitCommand(args, cwd) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.error) {
		throw new Error(`Could not execute git ${args.join(" ")}: ${result.error.message}`);
	}
	return {
		status: result.status ?? 1,
		stdout: (result.stdout ?? "").trim(),
		stderr: (result.stderr ?? "").trim(),
	};
}

/**
 * Determine whether HEAD is reachable from `<remote>/<branch>` even in a shallow checkout.
 *
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.branch]
 * @param {string} [options.remote]
 * @param {(args: string[], cwd: string) => { status: number, stdout: string, stderr: string }} [options.runGit]
 * @returns {{ onBranch: boolean, headSha: string }}
 */
export function isHeadOnRemoteBranch({
	cwd = process.cwd(),
	branch = DEFAULT_BRANCH,
	remote = DEFAULT_REMOTE,
	runGit = runGitCommand,
} = {}) {
	const headResult = runGit(["rev-parse", "HEAD"], cwd);
	if (headResult.status !== 0 || !headResult.stdout) {
		throw new Error(`Could not resolve HEAD commit: ${headResult.stderr || "unknown git error"}`);
	}
	const headSha = headResult.stdout;
	const remoteRef = `refs/remotes/${remote}/${branch}`;
	const refspec = `refs/heads/${branch}:${remoteRef}`;

	const shallowFetch = runGit(["fetch", "--no-tags", "--depth=1", remote, refspec], cwd);
	if (shallowFetch.status !== 0) {
		throw new Error(
			`Could not fetch ${remote}/${branch} to verify tag ancestry: ${shallowFetch.stderr || "unknown git error"}`,
		);
	}

	const branchTip = runGit(["rev-parse", remoteRef], cwd);
	if (branchTip.status === 0 && branchTip.stdout === headSha) {
		return { onBranch: true, headSha };
	}

	const shallowCheck = runGit(["rev-parse", "--is-shallow-repository"], cwd);
	const isShallow = shallowCheck.status === 0 && shallowCheck.stdout === "true";
	const fullFetchArgs = isShallow
		? ["fetch", "--no-tags", "--unshallow", remote, refspec]
		: ["fetch", "--no-tags", remote, refspec];
	const fullFetch = runGit(fullFetchArgs, cwd);
	if (fullFetch.status !== 0) {
		throw new Error(
			`Could not fetch full ${remote}/${branch} history to verify tag ancestry: ${fullFetch.stderr || "unknown git error"}`,
		);
	}

	const ancestor = runGit(["merge-base", "--is-ancestor", headSha, remoteRef], cwd);
	if (ancestor.status === 0) return { onBranch: true, headSha };
	if (ancestor.status === 1) return { onBranch: false, headSha };
	throw new Error(
		`Could not verify whether ${headSha} is on ${remote}/${branch}: ${ancestor.stderr || "unknown git error"}`,
	);
}

/**
 * Pure decision for whether a desktop-release workflow run should proceed.
 *
 * @param {object} options
 * @param {string} [options.eventName]
 * @param {string} [options.refType]
 * @param {string} [options.refName]
 * @param {string} [options.packageVersion]
 * @param {boolean} [options.onMain]
 * @param {string} [options.branch]
 * @param {string} [options.headSha]
 * @returns {{ shouldBuild: boolean, notice?: string, error?: string }}
 */
export function evaluateReleaseScope({
	eventName = "",
	refType = "",
	refName = "",
	packageVersion = "",
	onMain = false,
	branch = DEFAULT_BRANCH,
	headSha = "",
} = {}) {
	if (eventName === "workflow_dispatch") {
		return { shouldBuild: true };
	}
	if (eventName !== "push" || refType !== "tag") {
		return {
			shouldBuild: false,
			notice: `Event ${eventName || "(unknown)"} (${refType || "unknown"} ${refName || ""}) does not trigger desktop-release; skipping.`,
		};
	}
	if (!onMain) {
		const commitLabel = headSha ? ` (${headSha.slice(0, 12)})` : "";
		return {
			shouldBuild: false,
			notice: `Tag ${refName}${commitLabel} is not on branch ${branch}; skipping desktop-release. Push the release commit to ${branch} before pushing the tag.`,
		};
	}
	if (refName !== `v${packageVersion}`) {
		return {
			shouldBuild: false,
			error: `Tag ${refName} does not match the desktop package version ${packageVersion}. Run node scripts/release/release-preflight.mjs before tagging.`,
		};
	}
	return { shouldBuild: true };
}

export function resolveDesktopReleaseScope({
	env = process.env,
	cwd = process.cwd(),
	branch = DEFAULT_BRANCH,
	remote = DEFAULT_REMOTE,
	runGit = runGitCommand,
	readVersion = () => desktopVersion(cwd),
} = {}) {
	const eventName = (env.EVENT_NAME ?? "").trim();
	const refType = (env.REF_TYPE ?? "").trim();
	const refName = (env.REF_NAME ?? "").trim();

	if (eventName === "workflow_dispatch") {
		return evaluateReleaseScope({ eventName, refType, refName, branch });
	}
	if (eventName !== "push" || refType !== "tag") {
		return evaluateReleaseScope({ eventName, refType, refName, branch });
	}

	const { onBranch, headSha } = isHeadOnRemoteBranch({ cwd, branch, remote, runGit });
	const packageVersion = onBranch ? readVersion() : "";
	return evaluateReleaseScope({
		eventName,
		refType,
		refName,
		packageVersion,
		onMain: onBranch,
		branch,
		headSha,
	});
}

function main(argv = process.argv.slice(2), env = process.env, io = console) {
	const githubOutput = argv.includes("--github-output");
	const result = resolveDesktopReleaseScope({ env });
	if (result.error) {
		io.error(`::error::${result.error}`);
		process.exitCode = 1;
		return;
	}
	if (result.notice) {
		io.error(`::notice::${result.notice}`);
		if (env.GITHUB_STEP_SUMMARY) {
			appendFileSync(env.GITHUB_STEP_SUMMARY, `### Desktop release skipped\n\n${result.notice}\n`);
		}
	}
	if (githubOutput) {
		io.log(`should-build=${result.shouldBuild ? "true" : "false"}`);
		return;
	}
	io.log(JSON.stringify(result, null, 2));
}

function isExecutedDirectly() {
	const invoked = process.argv[1];
	if (!invoked) return false;
	return fileURLToPath(import.meta.url).toLowerCase() === resolve(invoked).toLowerCase();
}

if (isExecutedDirectly()) {
	try {
		main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
