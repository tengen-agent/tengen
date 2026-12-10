import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { nameVerifiedMacosDmg, publishMacosAdhocRelease } from "./publish-macos-adhoc-release.mjs";

const VERSION = "0.6.41";
const SHA = "0123456789012345678901234567890123456789";
const RUN_ID = "7124";
const TAG = `macos-adhoc-${VERSION}-${RUN_ID}`;
const REPOSITORY = "example/tengen";

function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "tengen-adhoc-release-"));
	t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const calls = [];
	const publish = (override) => publishMacosAdhocRelease({
		directory,
		version: VERSION,
		sha: SHA,
		runId: RUN_ID,
		repository: REPOSITORY,
		github: (args) => {
			calls.push(args);
			return true;
		},
		...override,
	});
	const artifact = (arch) => {
		const target = join(directory, arch);
		mkdirSync(target);
		writeFileSync(join(target, "signed build.dmg"), `verified DMG fixture for ${arch}`);
		return nameVerifiedMacosDmg({ directory: target, arch, version: VERSION });
	};
	return { artifact, calls, directory, publish };
}

test("the CLI names the only non-empty DMG from the packaging working directory", (t) => {
	const { directory } = fixture(t);
	const release = join(directory, "release");
	mkdirSync(release);
	const cli = () => spawnSync(process.execPath, [join(import.meta.dirname, "publish-macos-adhoc-release.mjs"), "--name-verified", "release"], {
		cwd: directory,
		encoding: "utf8",
		env: { RELEASE_VERSION: VERSION, MAC_ARCH: "arm64" },
	});
	const source = join(release, "source.dmg");
	writeFileSync(source, "");
	const empty = cli();
	assert.equal(empty.status, 1);
	assert.match(empty.stderr, /must not be empty/);
	writeFileSync(source, "verified DMG fixture");
	const renamed = cli();
	assert.equal(renamed.status, 0, renamed.stderr);
	assert.deepEqual(readdirSync(release), [`Tengen-${VERSION}-macos-arm64.dmg`]);
});

test("both verified architectures are released together from this SHA without changing Latest", (t) => {
	const { artifact, calls, publish } = fixture(t);
	const arm64 = artifact("arm64");
	const x64 = artifact("x64");
	assert.equal(publish(), TAG);
	assert.deepEqual(calls[0], ["api", "--method", "POST", `repos/${REPOSITORY}/git/refs`, "-f", `ref=refs/tags/${TAG}`, "-f", `sha=${SHA}`]);
	const [, release] = calls;
	assert.deepEqual(release.slice(0, -4), [
		"release", "create", TAG, arm64, x64, "--repo", REPOSITORY, "--verify-tag", "--prerelease", "--latest=false",
	]);
	assert.match(release.at(-3), /macOS ad-hoc.*ARM64.*Intel x64/);
	assert.match(release.at(-1), /ad-hoc signed, not notarized, manual installation only/);
	assert.doesNotMatch(calls.flat().join(" "), /--clobber|latest\.yml/);
});

for (const missing of ["arm64", "x64"]) {
	test(`missing ${missing} artifact prevents creating any tag or release`, (t) => {
		const { artifact, calls, publish } = fixture(t);
		artifact(missing === "arm64" ? "x64" : "arm64");
		assert.throws(() => publish(), new RegExp(`Tengen-.*-macos-${missing}\\.dmg`));
		assert.deepEqual(calls, []);
	});
}

test("a wrong architecture name or any non-DMG asset prevents a pre-release", (t) => {
	const { artifact, calls, publish } = fixture(t);
	const arm64 = artifact("arm64");
	const x64 = artifact("x64");
	const wrong = join(x64, "..", `Tengen-${VERSION}-macos-arm64.dmg`);
	renameSync(x64, wrong);
	assert.throws(() => publish(), /Tengen-.*-macos-x64\.dmg/);
	renameSync(wrong, x64);
	writeFileSync(join(arm64, "..", "latest-mac.yml"), "no updater metadata");
	assert.throws(() => publish(), /Tengen-.*-macos-arm64\.dmg/);
	assert.deepEqual(calls, []);
});

test("rejects a symbolic-link DMG instead of following an artifact path", (t) => {
	const { artifact, calls, publish } = fixture(t);
	const arm64 = artifact("arm64");
	const x64 = artifact("x64");
	rmSync(x64);
	symlinkSync(arm64, x64);
	assert.throws(() => publish(), /Tengen-.*-macos-x64\.dmg/);
	assert.deepEqual(calls, []);
});

test("rejects unsafe release identifiers before invoking the GitHub CLI", (t) => {
	const { calls, publish } = fixture(t);
	assert.throws(() => publish({ sha: "main" }), /GITHUB_SHA/);
	assert.throws(() => publish({ runId: "--latest" }), /GITHUB_RUN_ID/);
	assert.throws(() => publish({ repository: "example/x\nowner/repo" }), /GITHUB_REPOSITORY/);
	assert.throws(() => publish({ repository: "example/.." }), /GITHUB_REPOSITORY/);
	assert.throws(() => publish({ version: "../../../file" }), /RELEASE_VERSION/);
	assert.deepEqual(calls, []);
});

test("a colliding tag is never moved, used for release, or overwritten", (t) => {
	const { artifact, publish } = fixture(t);
	artifact("arm64");
	artifact("x64");
	const calls = [];
	assert.throws(() => publish({ github: (args) => { calls.push(args); return false; } }), /No release was uploaded/);
	assert.deepEqual(calls.map((args) => args.slice(0, 3)), [["api", "--method", "POST"]]);
});
