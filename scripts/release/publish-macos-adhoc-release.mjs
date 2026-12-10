import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ARCHES = ["arm64", "x64"];
const PRERELEASE_NOTES = [
	"Self-use macOS build: ad-hoc signed, not notarized, manual installation only.",
	"",
	"Choose the arm64 DMG for Apple silicon or the x64 DMG for Intel. Open the DMG and drag Tengen to Applications.",
	"These builds do not receive automatic updates; download a new DMG to update them manually.",
].join("\n");

function assetName(version, arch) {
	if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("RELEASE_VERSION must be a desktop version such as 0.6.41.");
	if (!ARCHES.includes(arch)) throw new Error("MAC_ARCH must be arm64 or x64.");
	return `Tengen-${version}-macos-${arch}.dmg`;
}

// Only run after the signature verifier has established the app's actual architecture.
export function nameVerifiedMacosDmg({ directory, version, arch }) {
	const name = assetName(version, arch);
	const dmgs = readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.name.endsWith(".dmg"));
	if (dmgs.length !== 1 || !dmgs[0].isFile()) throw new Error("Expected exactly one verified macOS DMG.");
	const original = join(directory, dmgs[0].name);
	if (!lstatSync(original).size) throw new Error("The verified macOS DMG must not be empty.");
	const asset = join(directory, name);
	if (original !== asset) renameSync(original, asset);
	return asset;
}

function verifiedArtifact(directory, version, arch) {
	const name = assetName(version, arch);
	const archDirectory = join(directory, arch);
	const asset = join(archDirectory, name);
	const error = new Error(`Expected only a non-empty ${name} in the ${arch} artifact.`);
	if (!lstatSync(archDirectory, { throwIfNoEntry: false })?.isDirectory()) throw error;
	const entries = readdirSync(archDirectory, { withFileTypes: true });
	if (entries.length !== 1 || entries[0].name !== name || !entries[0].isFile() || !lstatSync(asset).size) throw error;
	// The gh CLI treats # in a file argument as an asset-label separator.
	if (asset.includes("#")) throw new Error("DMG asset paths cannot contain #.");
	return asset;
}

function runGh(args) {
	const result = spawnSync("gh", args, { stdio: "inherit" });
	if (result.error) throw new Error(`Could not run GitHub CLI: ${result.error.message}`);
	return result.status === 0;
}

export function publishMacosAdhocRelease({ directory, version, sha, runId, repository, github = runGh }) {
	if (!/^[a-f0-9]{40}$/i.test(sha ?? "")) throw new Error("GITHUB_SHA must identify the build commit.");
	if (!/^[1-9]\d*$/.test(runId ?? "")) throw new Error("GITHUB_RUN_ID must identify the build run.");
	if (!/^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i.test(repository ?? "")) {
		throw new Error("GITHUB_REPOSITORY must identify the release repository.");
	}
	const assets = ARCHES.map((arch) => verifiedArtifact(resolve(directory), version, arch));
	const tag = `macos-adhoc-${version}-${runId}`;
	// Create the ref explicitly: gh release create --target ignores the target if the tag already exists.
	// Fail closed on a collision; never move an existing tag or replace its release assets.
	if (!github(["api", "--method", "POST", `repos/${repository}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${sha}`])) {
		throw new Error(`Could not create ${tag} on the build commit. No release was uploaded.`);
	}
	if (!github([
		"release", "create", tag, ...assets, "--repo", repository, "--verify-tag", "--prerelease", "--latest=false",
		"--title", `Tengen ${version} — macOS ad-hoc (ARM64 & Intel x64)`, "--notes", PRERELEASE_NOTES,
	])) {
		throw new Error(`Could not publish ${tag}. Inspect the tag and any draft; a new dispatch uses a new tag.`);
	}
	return tag;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const [mode, directory, ...extra] = process.argv.slice(2);
		if (extra.length || !directory || (mode !== "--name-verified" && mode !== "--publish")) {
			throw new Error("Usage: publish-macos-adhoc-release.mjs <--name-verified|--publish> <directory>");
		}
		const version = process.env.RELEASE_VERSION;
		if (mode === "--name-verified") {
			nameVerifiedMacosDmg({ directory, version, arch: process.env.MAC_ARCH });
		} else {
			publishMacosAdhocRelease({
				directory,
				version,
				sha: process.env.GITHUB_SHA,
				runId: process.env.GITHUB_RUN_ID,
				repository: process.env.GITHUB_REPOSITORY,
			});
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
