import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { validateDesktopBuildEnvironment } from "./desktop-build-environment.mjs";
import { LINUX_PACKAGE_METADATA, LINUX_RELEASE_TARGETS } from "./linux-packaging-contract.mjs";
import { resolveMacPackagingConfig } from "./mac-packaging-contract.mjs";
import {
	resolveDefaultTargets,
	resolveElectronBuilderArtifactOptions,
	resolveElectronBuilderPublishMode,
	resolveElectronBuilderTargets,
	stagedBuilderEnvironment,
} from "./run-electron-builder.js";
import { WINDOWS_RELEASE_TARGETS } from "./windows-packaging-contract.mjs";

test("Linux release builds AppImage, Debian, and RPM artifacts together", () => {
	assert.deepEqual(resolveDefaultTargets("linux"), LINUX_RELEASE_TARGETS);
	assert.notEqual(resolveDefaultTargets("linux"), LINUX_RELEASE_TARGETS);
	assert.match(LINUX_PACKAGE_METADATA.author.email, /@/);
	assert.match(LINUX_PACKAGE_METADATA.maintainer, /<.+@.+>/);
	assert.match(LINUX_PACKAGE_METADATA.homepage, /^https:\/\//);
});

test("暂存目录打包不继承工作区包管理器，且不修改调用者环境", () => {
	const parent = { npm_execpath: "C:/Tools/pnpm.exe", npm_config_user_agent: "pnpm/12.29.0", PATH: "node-tools", TENGEN_BUILD_ENV: "test" };
	assert.deepEqual(stagedBuilderEnvironment(parent), { PATH: "node-tools", TENGEN_BUILD_ENV: "test" });
	assert.equal(parent.npm_execpath, "C:/Tools/pnpm.exe");
	assert.equal(parent.npm_config_user_agent, "pnpm/12.29.0");
});

test("electron-builder never publishes unless the caller explicitly opts in", () => {
	assert.equal(resolveElectronBuilderPublishMode(undefined), "never");
	assert.equal(resolveElectronBuilderPublishMode("always"), "always");
});

test("turns the ad-hoc build request into a signed manual-update DMG with no update metadata", () => {
	const { macSigning, updateConfig } = validateDesktopBuildEnvironment({
		env: { TENGEN_MAC_SIGNING_MODE: "adhoc" },
		platform: "darwin",
		arch: "arm64",
	});
	const config = resolveMacPackagingConfig(macSigning, updateConfig, "/staging/repair.app");
	assert.deepEqual(config.mac, { minimumSystemVersion: "13.0.0", target: ["dmg"], identity: "-", notarize: false, hardenedRuntime: false });
	assert.equal(config.publish, null);
	assert.equal(config.dmg.writeUpdateInfo, false);
	assert.equal(config.includeRepairHelper, false);
	assert.deepEqual(config.dmg.contents.map(({ type, path }) => [type, path]), [
		["file", undefined],
		["link", "/Applications"],
	]);

	const request = { config, platform: "mac", archs: ["arm64"], targets: [] };
	assert.deepEqual(resolveElectronBuilderArtifactOptions(request), { targets: ["dmg"], publishMode: "never" });
	assert.throws(() => resolveElectronBuilderArtifactOptions({ ...request, targets: ["dmg", "zip"] }), /only supports the dmg target/);
	assert.throws(() => resolveElectronBuilderArtifactOptions({ ...request, publish: "always" }), /--publish=never/);
	assert.throws(() => resolveElectronBuilderArtifactOptions({ ...request, archs: ["arm64", "x64"] }), /requires a single arm64 or x64/);
	assert.throws(
		() => resolveElectronBuilderArtifactOptions({ ...request, config: { ...config, publish: [] } }),
		/requires disabled update metadata/,
	);
});

test("keeps official Mac update outputs and the unsigned DMG helper layout unchanged", () => {
	const provider = { provider: "github", owner: "example", repo: "desktop" };
	const signed = resolveMacPackagingConfig({ mode: "developer-id", notarize: true }, provider, "/staging/repair.app");
	assert.deepEqual(signed.publish, [provider]);
	assert.equal(signed.mac.minimumSystemVersion, "13.0.0");
	assert.deepEqual(signed.mac.target, ["dmg", "zip"]);
	assert.equal(signed.mac.identity, undefined);
	assert.equal(signed.mac.notarize, true);
	assert.equal(signed.mac.hardenedRuntime, true);
	assert.equal(signed.dmg.writeUpdateInfo, undefined);
	assert.equal(signed.includeRepairHelper, false);
	const unsigned = resolveMacPackagingConfig({ mode: "unsigned" }, provider, "/staging/repair.app");
	assert.equal(unsigned.mac.identity, null);
	assert.equal(unsigned.includeRepairHelper, true);
	assert.equal(unsigned.dmg.contents[2].path, "/staging/repair.app");
});

test("Windows release builds Inno, MSI, and ZIP without exposing Inno to electron-builder", () => {
	assert.deepEqual(resolveDefaultTargets("win"), WINDOWS_RELEASE_TARGETS);
	assert.deepEqual(resolveElectronBuilderTargets("win", WINDOWS_RELEASE_TARGETS), {
		targets: ["dir", "msi", "zip"],
		usesInno: true,
	});
	assert.throws(
		() => resolveElectronBuilderTargets("linux", ["inno"]),
		/The inno target requires a Windows build/,
	);
});

test("package scripts can build every Linux format independently", async () => {
	const packageJson = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
	const scripts = packageJson.scripts;
	const expectedTargets = {
		"package:linux:appimage": "AppImage",
		"package:linux:deb": "deb",
		"package:linux:rpm": "rpm",
		"package:linux:tar.gz": "tar.gz",
	};

	assert.match(scripts["package:linux"], /--platform linux$/);
	assert.equal(scripts["dist:linux"], "pnpm run package:linux");
	assert.equal(scripts["package:linux:test"], "cross-env TENGEN_BUILD_ENV=test pnpm run package:linux");
	for (const [scriptName, target] of Object.entries(expectedTargets)) {
		assert.match(scripts[scriptName], new RegExp(`--platform linux --target ${target}$`));
		assert.equal(scripts[`dist:${scriptName.slice("package:".length)}`], `pnpm run ${scriptName}`);
		assert.equal(
			scripts[`${scriptName}:test`],
			`cross-env TENGEN_BUILD_ENV=test pnpm run ${scriptName}`,
		);
	}
});

test("package scripts can build every Windows format independently", async () => {
	const packageJson = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
	const scripts = packageJson.scripts;
	const expectedTargets = {
		"package:win:inno": "inno",
		"package:win:msi": "msi",
		"package:win:portable": "portable",
		"package:win:zip": "zip",
	};

	assert.match(scripts["package:win"], /--platform win$/);
	assert.equal(scripts["dist:win"], "pnpm run package:win");
	assert.equal(scripts["package:win:test"], "cross-env TENGEN_BUILD_ENV=test pnpm run package:win");
	for (const [scriptName, target] of Object.entries(expectedTargets)) {
		assert.match(scripts[scriptName], new RegExp(`--platform win --target ${target}$`));
		assert.equal(scripts[`dist:${scriptName.slice("package:".length)}`], `pnpm run ${scriptName}`);
		assert.equal(
			scripts[`${scriptName}:test`],
			`cross-env TENGEN_BUILD_ENV=test pnpm run ${scriptName}`,
		);
	}
	assert.equal(scripts["dist:win:test"], "pnpm run package:win:test");
});
