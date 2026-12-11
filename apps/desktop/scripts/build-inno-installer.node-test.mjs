import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NtExecutable } from "resedit";
import {
	assertAppUpdateConfig,
	buildWindowsUpdateMetadata,
	unpackedDirectory,
	writeInnoVerificationManifest,
} from "./build-inno-installer.mjs";
import { resolveUpdatePublishConfig } from "./resolve-update-publish-config.mjs";
import { verifyWindowsExecutableBranding } from "./windows-executable-branding.mjs";
import {
	OVERLAY_FORMAT_VERSION,
	OVERLAY_HEADER_SIZE,
	OVERLAY_MAGIC,
	TENGEN_WINDOWS_APP_ID,
	brandInstallerExecutable,
	buildWindowsInstallerShell,
	encodeOverlayHeader,
	packInstallerWithOverlay,
} from "./windows-installer-shell.mjs";
import { windowsSupplementalArtifactNames } from "./windows-packaging-contract.mjs";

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
	assert.match(installerScript, /^DisableDirPage=auto\r?$/m);
});

test("uses a Tengen-exclusive Inno AppId synced across installer.iss, Go shell, and packager", async () => {
	const installerScript = await readFile(join(import.meta.dirname, "..", "build", "installer.iss"), "utf8");
	const goVersionFile = await readFile(
		join(import.meta.dirname, "..", "native", "windows-installer", "version.go"),
		"utf8",
	);

	// Must never reuse the legacy open-vetta AppId.
	assert.doesNotMatch(installerScript, /A2B92798-AB76-4F6B-A9B9-C252DBCB617C/i);
	assert.doesNotMatch(goVersionFile, /A2B92798-AB76-4F6B-A9B9-C252DBCB617C/i);

	// Inno Setup escapes the leading '{' as '{{'.
	assert.ok(
		installerScript.includes(`AppId={${TENGEN_WINDOWS_APP_ID}`),
		`installer.iss AppId must match ${TENGEN_WINDOWS_APP_ID}`,
	);
	assert.ok(
		goVersionFile.includes(`appID      = "${TENGEN_WINDOWS_APP_ID}"`) ||
			goVersionFile.includes(`appID = "${TENGEN_WINDOWS_APP_ID}"`),
		`version.go appID must match ${TENGEN_WINDOWS_APP_ID}`,
	);
});

test("installer.iss supports WebView2 shell outer-EXE cache seeding and progress reporting", async () => {
	const installerScript = await readFile(join(import.meta.dirname, "..", "build", "installer.iss"), "utf8");
	assert.match(installerScript, /\{param:TENGENOUTEREXE\|\}/);
	assert.match(installerScript, /\{param:TENGENPROGRESS\}/);
	// CurInstallProgressChanged must not reject non-background installs when /TENGENPROGRESS is passed.
	const progressFn = installerScript.slice(
		installerScript.indexOf("procedure CurInstallProgressChanged"),
		installerScript.indexOf("procedure CurStepChanged"),
	);
	assert.doesNotMatch(progressFn, /if not IsBackgroundUpdate\(\) then/);
});

test("keeps the WebView2 installer UI icon in sync with build/icon.png", async () => {
	const [buildIcon, installerIcon] = await Promise.all([
		readFile(join(import.meta.dirname, "..", "build", "icon.png")),
		readFile(join(import.meta.dirname, "..", "native", "windows-installer", "ui", "icon.png")),
	]);
	assert.ok(buildIcon.equals(installerIcon), "native/windows-installer/ui/icon.png must match build/icon.png");
});

test("brands a Windows installer shell executable and packs a verified PE overlay", async () => {
	const workDir = await mkdtemp(join(tmpdir(), "tengen-shell-pack-test-"));
	try {
		const stubPath = join(workDir, "stub.exe");
		const payloadPath = join(workDir, "inner-inno.exe");
		const outputPath = join(workDir, "Tengen-0.1.1-win-x64.exe");

		const emptyExe = NtExecutable.createEmpty(false, false);
		await writeFile(stubPath, Buffer.from(emptyExe.generate()));
		await brandInstallerExecutable({
			executablePath: stubPath,
			version: "0.1.1",
			arch: "x64",
		});
		await verifyWindowsExecutableBranding(stubPath);

		const stubBytes = await readFile(stubPath);
		const payloadBytes = Buffer.from("synthetic-inno-setup-payload-bytes".repeat(128));
		await writeFile(payloadPath, payloadBytes);

		const result = await packInstallerWithOverlay({
			stubPath,
			payloadPath,
			outputPath,
		});
		const packed = await readFile(outputPath);
		const expectedDigest = createHash("sha256").update(payloadBytes).digest();

		assert.equal(result.payloadSize, payloadBytes.length);
		assert.equal(result.payloadSha256, expectedDigest.toString("hex"));
		assert.equal(result.totalSize, stubBytes.length + OVERLAY_HEADER_SIZE + payloadBytes.length);
		assert.equal(packed.length, result.totalSize);

		const header = packed.subarray(stubBytes.length, stubBytes.length + OVERLAY_HEADER_SIZE);
		assert.equal(header.subarray(0, 16).toString("ascii"), OVERLAY_MAGIC);
		assert.equal(header.readUInt32LE(16), OVERLAY_FORMAT_VERSION);
		assert.equal(Number(header.readBigUInt64LE(24)), payloadBytes.length);
		assert.ok(header.subarray(32, 64).equals(expectedDigest));
		assert.ok(packed.subarray(stubBytes.length + OVERLAY_HEADER_SIZE).equals(payloadBytes));

		assert.throws(() => encodeOverlayHeader(0, expectedDigest), /invalid payload size/);
		assert.throws(() => encodeOverlayHeader(10, Buffer.alloc(16)), /32 bytes/);
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});

test(
	"compiled Go WebView2 shell preserves branding, extracts overlay payload, and forwards silent/update args",
	{ skip: process.platform !== "win32" },
	async () => {
		const arch = process.arch === "arm64" ? "arm64" : "x64";
		const goArch = arch === "arm64" ? "arm64" : "amd64";
		const workDir = await mkdtemp(join(tmpdir(), "tengen-shell-e2e-"));
		try {
			const payloadSrcDir = join(workDir, "payload-src");
			await mkdir(payloadSrcDir, { recursive: true });
			await writeFile(
				join(payloadSrcDir, "go.mod"),
				"module fake-inno-payload\n\ngo 1.25.3\n",
				"utf8",
			);
			await writeFile(
				join(payloadSrcDir, "main.go"),
				[
					"package main",
					"import (",
					'	"encoding/json"',
					'	"os"',
					'	"strings"',
					")",
					"func main() {",
					"	var outPath string",
					"	for _, arg := range os.Args[1:] {",
					'		if strings.HasPrefix(arg, "/OUT=") {',
					'			outPath = strings.TrimPrefix(arg, "/OUT=")',
					"		}",
					"	}",
					'	if outPath == "" { os.Exit(2) }',
					"	data, err := json.Marshal(os.Args[1:])",
					"	if err != nil { os.Exit(3) }",
					"	if err := os.WriteFile(outPath, data, 0o600); err != nil { os.Exit(4) }",
					"}",
					"",
				].join("\n"),
				"utf8",
			);

			const innerPayloadPath = join(workDir, "fake-inno.exe");
			execFileSync("go.exe", ["build", "-o", innerPayloadPath, "."], {
				cwd: payloadSrcDir,
				env: { ...process.env, CGO_ENABLED: "0", GOOS: "windows", GOARCH: goArch },
				stdio: "inherit",
			});

			const stubPath = join(workDir, "shell-stub.exe");
			const packedPath = join(workDir, `Tengen-0.1.1-win-${arch}.exe`);
			buildWindowsInstallerShell({ arch, version: "0.1.1", outputPath: stubPath });
			await brandInstallerExecutable({ executablePath: stubPath, version: "0.1.1", arch });
			await verifyWindowsExecutableBranding(stubPath);
			await packInstallerWithOverlay({
				stubPath,
				payloadPath: innerPayloadPath,
				outputPath: packedPath,
			});

			// 1. Silent manual install injects /TENGENOUTEREXE pointing to the outer EXE.
			const silentOut = join(workDir, "silent-args.json");
			execFileSync(packedPath, ["/VERYSILENT", `/DIR=${join(workDir, "installed")}`, `/OUT=${silentOut}`], {
				windowsHide: true,
			});
			const silentArgs = JSON.parse(await readFile(silentOut, "utf8"));
			assert.deepEqual(silentArgs, [
				"/VERYSILENT",
				`/DIR=${join(workDir, "installed")}`,
				`/OUT=${silentOut}`,
				`/TENGENOUTEREXE=${packedPath}`,
			]);

			// 2. Background update passes arguments through verbatim without /TENGENOUTEREXE.
			const bgOut = join(workDir, "bg-args.json");
			execFileSync(packedPath, ["/VERYSILENT", "/TENGENUPDATE=true", `/OUT=${bgOut}`], {
				windowsHide: true,
			});
			const bgArgs = JSON.parse(await readFile(bgOut, "utf8"));
			assert.deepEqual(bgArgs, ["/VERYSILENT", "/TENGENUPDATE=true", `/OUT=${bgOut}`]);
		} finally {
			await rm(workDir, { recursive: true, force: true });
		}
	},
);
