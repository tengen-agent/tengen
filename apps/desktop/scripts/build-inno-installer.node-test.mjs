import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	assertAppUpdateConfig,
	buildWindowsUpdateMetadata,
	unpackedDirectory,
	writeInnoVerificationManifest,
} from "./build-inno-installer.mjs";
import { windowsSupplementalArtifactNames } from "./windows-packaging-contract.mjs";
import { resolveUpdatePublishConfig } from "./resolve-update-publish-config.mjs";

test("refuses to build an installer whose packed version lost the updater config", async () => {
	const sourceDir = await mkdtemp(join(tmpdir(), "tengen-inno-test-"));
	const version = "0.5.42";
	const resourcesDir = join(sourceDir, "versions", version, "resources");
	await mkdir(resourcesDir, { recursive: true });

	try {
		const publishConfig = resolveUpdatePublishConfig({
			TENGEN_UPDATE_PROVIDER: "generic",
			TENGEN_UPDATE_URL: "https://releases.tengen.dev/desktop/test",
		});
		assert.ok(publishConfig);
		assert.throws(
			() => assertAppUpdateConfig(sourceDir, version, publishConfig),
			/updater config missing from the packed version/,
		);
		await writeFile(join(resourcesDir, "app-update.yml"), "provider: generic\n", "utf8");
		assert.doesNotThrow(() => assertAppUpdateConfig(sourceDir, version, publishConfig));
	} finally {
		await rm(sourceDir, { recursive: true, force: true });
	}
});

test("writes a stable versioned file manifest for pre-publish verification", async () => {
	const sourceDir = await mkdtemp(join(tmpdir(), "tengen-inno-test-"));
	const manifestPath = join(sourceDir, "installer.files.json");
	const versionDir = join(sourceDir, "version");
	await mkdir(join(versionDir, "resources"), { recursive: true });
	await Promise.all([
		writeFile(join(versionDir, "Tengen.exe"), "exe"),
		writeFile(join(versionDir, "resources", "app.asar"), "asar"),
	]);

	try {
		await writeInnoVerificationManifest(versionDir, manifestPath, "1.2.3");
		assert.deepEqual(JSON.parse(await readFile(manifestPath, "utf8")), {
			version: "1.2.3",
			files: [
				{ path: "resources/app.asar", size: 4 },
				{ path: "Tengen.exe", size: 3 },
			],
		});
	} finally {
		await rm(sourceDir, { recursive: true, force: true });
	}
});

test("maps each Windows architecture to the electron-builder unpacked directory", () => {
	assert.equal(unpackedDirectory("x64", "release"), join("release", "win-unpacked"));
	assert.equal(unpackedDirectory("arm64", "release"), join("release", "win-arm64-unpacked"));
	assert.throws(() => unpackedDirectory("ia32", "release"), /unsupported Windows architecture: ia32/);
});

test("names supplemental Windows packages per architecture", () => {
	assert.deepEqual(windowsSupplementalArtifactNames("1.2.3"), ["Tengen-1.2.3-win-x64.msi", "Tengen-1.2.3-win-x64.zip"]);
	assert.deepEqual(windowsSupplementalArtifactNames("1.2.3", "arm64"), [
		"Tengen-1.2.3-win-arm64.msi",
		"Tengen-1.2.3-win-arm64.zip",
	]);
});

test("records the built Windows platform tag in latest.yml metadata", () => {
	const metadata = buildWindowsUpdateMetadata({
		version: "1.2.3",
		arch: "x64",
		fileName: "Tengen-1.2.3-win-x64.exe",
		sha512: "abc",
		size: 123,
		releaseDate: "2026-12-07T00:00:00.000Z",
	});
	assert.deepEqual(metadata.platforms, ["win32-x64"]);
	assert.equal(metadata.path, "Tengen-1.2.3-win-x64.exe");
	assert.deepEqual(metadata.files, [{ url: "Tengen-1.2.3-win-x64.exe", sha512: "abc", size: 123 }]);
});

test("disables Inno Setup RedirectionGuard for per-user installs so child Scoop junctions stay usable", async () => {
	const installerScript = await readFile(join(import.meta.dirname, "..", "build", "installer.iss"), "utf8");
	assert.match(installerScript, /^PrivilegesRequired=lowest\r?$/m);
	assert.match(installerScript, /^RedirectionGuard=no\r?$/m);
});
