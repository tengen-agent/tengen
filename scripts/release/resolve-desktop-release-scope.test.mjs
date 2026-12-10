import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateReleaseScope } from "./resolve-desktop-release-scope.mjs";

const SCRIPT_PATH = join(import.meta.dirname, "resolve-desktop-release-scope.mjs");

function git(cwd, args) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function writeDesktopPackage(repo, version) {
	mkdirSync(join(repo, "apps/desktop"), { recursive: true });
	writeFileSync(join(repo, "apps/desktop/package.json"), JSON.stringify({ name: "@tengen-agent/desktop", version }));
}

function shallowCheckoutTag(root, remote, tagName, name) {
	const checkout = join(root, name);
	mkdirSync(checkout);
	git(checkout, ["init"]);
	git(checkout, ["remote", "add", "origin", remote]);
	// Remove default fetch refspec to ensure explicit refspec fetching works under minimal checkout configs.
	git(checkout, ["config", "--unset-all", "remote.origin.fetch"]);
	// Mirror actions/checkout@v4 default shallow tag checkout (file:// needs --no-local for real shallow clone).
	git(checkout, ["fetch", "--no-tags", "--depth=1", "origin", `+refs/tags/${tagName}:refs/tags/${tagName}`]);
	git(checkout, ["checkout", "--force", "FETCH_HEAD"]);
	expect(git(checkout, ["rev-parse", "--is-shallow-repository"])).toBe("true");
	return checkout;
}

function runScopeCli(cwd, env) {
	return spawnSync(process.execPath, [SCRIPT_PATH, "--github-output"], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

describe("evaluateReleaseScope", () => {
	it("always allows workflow_dispatch runs", () => {
		expect(evaluateReleaseScope({ eventName: "workflow_dispatch" })).toEqual({ shouldBuild: true });
	});

	it("skips tags that are not on the main branch without failing", () => {
		const result = evaluateReleaseScope({
			eventName: "push",
			refType: "tag",
			refName: "v0.6.47",
			packageVersion: "0.6.47",
			onMain: false,
			headSha: "1234567890abcdef1234567890abcdef12345678",
		});
		expect(result.shouldBuild).toBe(false);
		expect(result.error).toBeUndefined();
		expect(result.notice).toContain("is not on branch main");
	});

	it("fails when a main-branch tag does not match apps/desktop/package.json", () => {
		const result = evaluateReleaseScope({
			eventName: "push",
			refType: "tag",
			refName: "v0.6.99",
			packageVersion: "0.6.47",
			onMain: true,
		});
		expect(result.shouldBuild).toBe(false);
		expect(result.error).toContain("does not match the desktop package version 0.6.47");
	});
});

describe("resolve-desktop-release-scope CLI with shallow tag checkouts", () => {
	let root = "";
	let remoteUrl = "";
	let work = "";

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "tengen-release-scope-test-"));
		const remote = join(root, "origin.git");
		work = join(root, "work");
		mkdirSync(remote);
		mkdirSync(work);
		remoteUrl = `file:///${remote.replaceAll("\\", "/")}`;
		git(remote, ["init", "--bare", "--initial-branch=main"]);
		git(work, ["init", "--initial-branch=main"]);
		git(work, ["config", "user.name", "Release Test"]);
		git(work, ["config", "user.email", "release-test@example.com"]);
		git(work, ["remote", "add", "origin", remoteUrl]);

		writeDesktopPackage(work, "0.6.47");
		git(work, ["add", "."]);
		git(work, ["commit", "-m", "release v0.6.47"]);
		git(work, ["tag", "v0.6.47"]);
		git(work, ["tag", "v0.6.99"]);
		git(work, ["push", "origin", "main", "v0.6.47", "v0.6.99"]);

		git(work, ["checkout", "-b", "dev"]);
		writeFileSync(join(work, "dev-only.txt"), "not on main\n");
		git(work, ["add", "."]);
		git(work, ["commit", "-m", "dev work"]);
		git(work, ["tag", "v0.6.47-dev"]);
		git(work, ["push", "origin", "dev", "v0.6.47-dev"]);
	}, 20_000);

	afterAll(() => {
		if (root) rmSync(root, { recursive: true, force: true });
	});

	it("builds when a matching v* tag points to main HEAD", () => {
		const checkout = shallowCheckoutTag(root, remoteUrl, "v0.6.47", "checkout-main-head");
		const result = runScopeCli(checkout, {
			EVENT_NAME: "push",
			REF_TYPE: "tag",
			REF_NAME: "v0.6.47",
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("should-build=true");
	}, 15_000);

	it("fails when a tag on main does not match the desktop package version", () => {
		const checkout = shallowCheckoutTag(root, remoteUrl, "v0.6.99", "checkout-version-mismatch");
		const result = runScopeCli(checkout, {
			EVENT_NAME: "push",
			REF_TYPE: "tag",
			REF_NAME: "v0.6.99",
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("::error::");
		expect(result.stderr).toContain("does not match the desktop package version 0.6.47");
	}, 15_000);

	it("skips a v* tag pushed from a non-main branch and writes a summary notice", () => {
		const checkout = shallowCheckoutTag(root, remoteUrl, "v0.6.47-dev", "checkout-dev-tag");
		const summaryPath = join(root, "summary.md");
		const result = runScopeCli(checkout, {
			EVENT_NAME: "push",
			REF_TYPE: "tag",
			REF_NAME: "v0.6.47-dev",
			GITHUB_STEP_SUMMARY: summaryPath,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("should-build=false");
		expect(result.stderr).toContain("::notice::");
		expect(result.stderr).toContain("is not on branch main");
		expect(readFileSync(summaryPath, "utf8")).toContain("is not on branch main");
	}, 15_000);

	it("builds when main has moved ahead of a matching v* tag commit", () => {
		git(work, ["checkout", "main"]);
		writeFileSync(join(work, "after-tag.txt"), "follow-up commit on main\n");
		git(work, ["add", "."]);
		git(work, ["commit", "-m", "post-release commit"]);
		git(work, ["push", "origin", "main"]);

		const checkout = shallowCheckoutTag(root, remoteUrl, "v0.6.47", "checkout-main-ancestor");
		const result = runScopeCli(checkout, {
			EVENT_NAME: "push",
			REF_TYPE: "tag",
			REF_NAME: "v0.6.47",
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("should-build=true");
	}, 15_000);
});
