import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import afterPack, { verifyPackagedResourcesForContext } from "./after-pack.mjs";
import {
	CLI_BUNDLE_RELATIVE_PATH,
	CLI_LAUNCHER_MAX_BYTES,
	cliLauncherRelativePath,
	findForbiddenExtraResources,
	findPackagedResourceViolations,
	gitSshResourcePaths,
	readAsarHeader,
	resolvePackagedResourcesDir,
	resolvePlatformTagFromBuilderContext,
} from "./packaged-resource-contract.mjs";

const SHERPA = "sherpa-onnx-win-x64";
// builder-util Arch 枚举值。
const X64 = 1;
const ARM64 = 3;

/** 按 asar 的 Pickle 布局写出只有头部的归档，足以覆盖头部解析与路径查找。 */
function writeAsar(path, header) {
	const json = Buffer.from(JSON.stringify(header));
	const padded = Math.ceil(json.length / 4) * 4;
	const headerPickle = Buffer.alloc(8 + padded);
	headerPickle.writeUInt32LE(4 + padded, 0);
	headerPickle.writeUInt32LE(json.length, 4);
	json.copy(headerPickle, 8);
	const sizePickle = Buffer.alloc(8);
	sizePickle.writeUInt32LE(4, 0);
	sizePickle.writeUInt32LE(headerPickle.length, 4);
	writeFileSync(path, Buffer.concat([sizePickle, headerPickle]));
}

function asarHeader({ sherpa }) {
	const nodeModules = { ws: { files: { "package.json": { size: 2, offset: "0" } } } };
	if (sherpa) {
		nodeModules[SHERPA] = {
			files: {
				"package.json": { size: 2, offset: "2" },
				"sherpa-onnx.node": { size: 1, unpacked: true },
			},
		};
	}
	return { files: { "package.json": { size: 2, offset: "4" }, node_modules: { files: nodeModules } } };
}

/**
 * 生成 electron-builder 的标准产物目录。Windows/Linux 是 <appOutDir>/resources，
 * macOS 是 <appOutDir>/Tengen.app/Contents/Resources。
 */
const CLI_PLATFORM_TAGS = { win32: ["win32-x64", "win32-arm64"], darwin: ["darwin-arm64", "darwin-x64"], linux: ["linux-x64"] };

function writeResource(resourcesDir, relativePath, content) {
	const path = join(resourcesDir, ...relativePath.split("/"));
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
}

function packagedApp(
	t,
	{ platform = "win32", sherpaInAsar = false, sherpaUnpacked = false, extraDirs = [], asar = true, cli = true } = {},
) {
	const root = mkdtempSync(join(tmpdir(), "tengen-resource-contract-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const appOutDir = join(root, "out");
	const resourcesDir = resolvePackagedResourcesDir({ appOutDir, electronPlatformName: platform, productFilename: "Tengen" });
	mkdirSync(resourcesDir, { recursive: true });
	if (asar) writeAsar(join(resourcesDir, "app.asar"), asarHeader({ sherpa: sherpaInAsar }));
	if (sherpaUnpacked) {
		const unpacked = join(resourcesDir, "app.asar.unpacked", "node_modules", SHERPA);
		mkdirSync(unpacked, { recursive: true });
		writeFileSync(join(unpacked, "package.json"), "{}");
		writeFileSync(join(unpacked, "sherpa-onnx.node"), "native");
	}
	for (const directory of extraDirs) mkdirSync(join(resourcesDir, directory), { recursive: true });
	if (cli) {
		for (const tag of CLI_PLATFORM_TAGS[platform]) {
			writeResource(resourcesDir, cliLauncherRelativePath(tag), "launcher");
			for (const resource of gitSshResourcePaths(tag)) writeResource(resourcesDir, resource, "git ssh");
		}
		writeResource(resourcesDir, CLI_BUNDLE_RELATIVE_PATH, "// cli");
	}
	return { root, appOutDir, resourcesDir };
}

test("rejects extraResources that would ship speech models or Node/Python vendor runtimes", () => {
	assert.deepEqual(
		findForbiddenExtraResources([
			{ from: "im-gateway", to: "im-gateway" },
			{ from: "system-plugins", to: "system-plugins" },
			{ from: "build", to: "build" },
		]),
		[],
	);
	assert.deepEqual(findForbiddenExtraResources([{ from: "vendor", to: "vendor" }]), [
		"default package must not register extraResources from=vendor",
		"default package must not register extraResources to=vendor",
	]);
	// 改名或子目录也不能绕过。
	assert.equal(findForbiddenExtraResources([{ from: "models", to: "speech-models/zh" }]).length, 1);
	assert.equal(findForbiddenExtraResources([{ from: "./vendor/node", to: "runtimes" }]).length, 1);
});

test("reads the asar header written by electron-builder's pickle layout", (t) => {
	const { resourcesDir } = packagedApp(t, { sherpaInAsar: true });
	const header = readAsarHeader(join(resourcesDir, "app.asar"));
	assert.equal(header.files.node_modules.files[SHERPA].files["sherpa-onnx.node"].unpacked, true);
});

test("rejects model and vendor directories in every default package", (t) => {
	const { resourcesDir } = packagedApp(t, {
		extraDirs: ["speech-models/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30", "vendor/python"],
	});
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir }), [
		"default package must not contain Resources/speech-models",
		"default package must not contain Resources/vendor",
	]);
});

test("rejects the Sherpa speech engine in every package because it is installed on demand", (t) => {
	const packedOnly = packagedApp(t, { sherpaInAsar: true });
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir: packedOnly.resourcesDir }), [
		`default package must not contain node_modules/${SHERPA}; it is installed on demand`,
	]);
	const unpackedOnly = packagedApp(t, { sherpaUnpacked: true });
	assert.equal(
		findPackagedResourceViolations({ resourcesDir: unpackedOnly.resourcesDir }).length,
		1,
	);
	const clean = packagedApp(t);
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir: clean.resourcesDir }), []);
});

test("rejects koffi prebuilds for platforms other than the packaged one", (t) => {
	const { resourcesDir } = packagedApp(t);
	const prebuilds = join(resourcesDir, "app.asar.unpacked", "node_modules", "koffi", "build", "koffi");
	mkdirSync(join(prebuilds, "win32_x64"), { recursive: true });
	assert.deepEqual(
		findPackagedResourceViolations({ resourcesDir, platformTag: "win32-x64" }),
		[],
	);

	mkdirSync(join(prebuilds, "linux_x64"));
	assert.deepEqual(
		findPackagedResourceViolations({ resourcesDir, platformTag: "win32-x64" }),
		["win32-x64 package must not contain node_modules/koffi/build/koffi/linux_x64"],
	);
});

test("afterPack rejects a Windows package that still carries every koffi prebuild", async (t) => {
	const { appOutDir, resourcesDir } = packagedApp(t);
	const prebuilds = join(resourcesDir, "app.asar.unpacked", "node_modules", "koffi", "build", "koffi");
	for (const triplet of ["win32_x64", "win32_arm64", "darwin_arm64"]) mkdirSync(join(prebuilds, triplet), { recursive: true });
	const context = { appOutDir, electronPlatformName: "win32", arch: X64, packager: { appInfo: { productFilename: "Tengen" } } };
	await assert.rejects(
		afterPack(context),
		(error) =>
			error.message.includes("node_modules/koffi/build/koffi/win32_arm64") &&
			error.message.includes("node_modules/koffi/build/koffi/darwin_arm64") &&
			!error.message.includes("koffi/build/koffi/win32_x64"),
	);
});

test("rejects debug symbols inside app.asar or app.asar.unpacked", (t) => {
	const { resourcesDir } = packagedApp(t);
	const pty = join(resourcesDir, "app.asar.unpacked", "node_modules", "@lydell", "node-pty-win32-x64");
	mkdirSync(pty, { recursive: true });
	writeFileSync(join(pty, "conpty.node"), "native");
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir }), []);

	writeFileSync(join(pty, "conpty.pdb"), "symbols");
	writeAsar(join(resourcesDir, "app.asar"), {
		files: { main: { files: { "index.pdb": { size: 1, offset: "0" } } } },
	});
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir }), [
		"package must not contain debug symbols: main/index.pdb",
		"package must not contain debug symbols: node_modules/@lydell/node-pty-win32-x64/conpty.pdb",
	]);
});

test("rejects the OCR engine's wasm runtime and ONNX models because they are installed on demand", (t) => {
	const { resourcesDir } = packagedApp(t);
	writeResource(resourcesDir, "app.asar.unpacked/ocr-runner/pdf/pdf.worker.min.mjs", "// pdf.js");
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir }), []);

	writeResource(resourcesDir, "app.asar.unpacked/ocr-runner/assets/ort-wasm-simd-threaded.jsep-a1b2.wasm", "wasm");
	writeResource(resourcesDir, "ocr-runner/ort/ort-wasm-simd-threaded.jsep.mjs", "// ORT glue");
	writeAsar(join(resourcesDir, "app.asar"), {
		files: { "ocr-runner": { files: { "ocr-models": { files: { "ppocrv5_det.onnx": { size: 1, offset: "0" } } } } } },
	});
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir }), [
		"package must not contain ocr-runner/assets/ort-wasm-simd-threaded.jsep-a1b2.wasm; the OCR engine is installed on demand",
		"package must not contain ocr-runner/ocr-models/ppocrv5_det.onnx; the OCR engine is installed on demand",
		"package must not contain ocr-runner/ort/ort-wasm-simd-threaded.jsep.mjs; the OCR engine is installed on demand",
	]);
});

test("requires the small tengen CLI launcher and its bundle in every release package", (t) => {
	const complete = packagedApp(t);
	assert.deepEqual(
		findPackagedResourceViolations({
			resourcesDir: complete.resourcesDir,
			platformTag: "win32-x64",
		}),
		[],
	);

	const missing = packagedApp(t, { platform: "linux", cli: false });
	assert.deepEqual(
		findPackagedResourceViolations({ resourcesDir: missing.resourcesDir, platformTag: "linux-x64" }),
		[
			"linux-x64 package is missing the tengen CLI launcher Resources/cli-app/bin/linux-x64/tengen",
			"linux-x64 package is missing the bundled tengen CLI Resources/coding-agent/dist/tengen-cli.mjs",
			"linux-x64 package is missing the Git SSH resource Resources/cli-app/bin/linux-x64/tengen-git-ssh",
			"linux-x64 package is missing the Git SSH resource Resources/cli-app/bin/linux-x64/git-ssh-client.cjs",
		],
	);
});

test("rejects a tengen CLI that embeds its own JavaScript runtime", (t) => {
	const { resourcesDir } = packagedApp(t, { platform: "darwin" });
	writeResource(resourcesDir, cliLauncherRelativePath("darwin-arm64"), Buffer.alloc(CLI_LAUNCHER_MAX_BYTES + 1));
	const violations = findPackagedResourceViolations({ resourcesDir, platformTag: "darwin-arm64" });
	assert.equal(violations.length, 1);
	assert.match(violations[0], /cli-app\/bin\/darwin-arm64\/tengen is \d+ bytes; the tengen CLI must run on Electron's Node/);
});

test("reports a missing app.asar instead of passing an empty layout", (t) => {
	const { resourcesDir } = packagedApp(t, { asar: false });
	assert.deepEqual(findPackagedResourceViolations({ resourcesDir }), [
		"packaged Resources/app.asar is missing",
	]);
});

test("maps electron-builder contexts to target platform tags", () => {
	assert.equal(resolvePlatformTagFromBuilderContext({ electronPlatformName: "win32", arch: X64 }), "win32-x64");
	assert.equal(resolvePlatformTagFromBuilderContext({ electronPlatformName: "win32", arch: ARM64 }), "win32-arm64");
	assert.equal(resolvePlatformTagFromBuilderContext({ electronPlatformName: "darwin", arch: ARM64 }), "darwin-arm64");
	assert.throws(() => resolvePlatformTagFromBuilderContext({ electronPlatformName: "linux", arch: 9 }), /unsupported/);
});

// afterPack 端到端：从 electron-builder 上下文出发检查真实产物。
test("afterPack accepts a clean Windows x64 build and rejects one that still ships Sherpa", (t) => {
	const clean = packagedApp(t);
	const cleanContext = {
		appOutDir: clean.appOutDir,
		electronPlatformName: "win32",
		arch: X64,
		packager: { appInfo: { productFilename: "Tengen" } },
	};
	assert.doesNotThrow(() => verifyPackagedResourcesForContext(cleanContext));

	const legacy = packagedApp(t, { sherpaInAsar: true, sherpaUnpacked: true });
	const legacyContext = { ...cleanContext, appOutDir: legacy.appOutDir };
	assert.throws(
		() => verifyPackagedResourcesForContext(legacyContext),
		(error) =>
			error.message.startsWith("[after-pack] win32-x64 package violates") &&
			error.message.includes(`must not contain node_modules/${SHERPA}`),
	);
});

test("the afterPack resource check accepts a clean Windows ARM64 package", (t) => {
	const arm64 = packagedApp(t);
	const arm64Context = { appOutDir: arm64.appOutDir, electronPlatformName: "win32", arch: ARM64 };
	assert.doesNotThrow(() => verifyPackagedResourcesForContext(arm64Context));
});

for (const [platform, arch] of [
	["linux", X64],
	["darwin", ARM64],
]) {
	test(`afterPack verifies ${platform} resources without Windows packaging dependencies`, async (t) => {
		const { appOutDir, resourcesDir } = packagedApp(t, { platform });
		const context = {
			appOutDir,
			electronPlatformName: platform,
			arch,
			packager: { appInfo: { productFilename: "Tengen" } },
		};
		await afterPack(context);

		mkdirSync(join(resourcesDir, "vendor", "node"), { recursive: true });
		await assert.rejects(afterPack(context), /package violates[\s\S]*Resources\/vendor/);
	});
}
