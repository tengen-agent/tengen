import assert from "node:assert/strict";
import test from "node:test";
import {
	createStagedDependencyFilter,
	ON_DEMAND_NATIVE_DEPENDENCIES,
	resolveMainBundleExternals,
	resolvePackagedNativeDependencies,
	resolvePrebuildDirNames,
} from "./packaged-native-dependencies.mjs";

test("never stages the Sherpa speech engine because users install it on demand", () => {
	assert.deepEqual(ON_DEMAND_NATIVE_DEPENDENCIES, ["sherpa-onnx-win-x64"]);
	for (const platform of ["darwin", "win32", "linux"]) {
		const result = resolvePackagedNativeDependencies(new Set([platform]));
		assert.ok(![...result.required, ...result.optional].includes("sherpa-onnx-win-x64"));
		assert.ok(!result.asarUnpack.some((pattern) => pattern.includes("sherpa")));
	}
	assert.ok(!resolveMainBundleExternals().includes("sherpa-onnx-win-x64"));
});

test("stages the node-pty wrapper everywhere and only matching-OS binary packages", () => {
	// 壳是纯 JS、三平台都要；二进制包按 OS 分，串平台就等于把别的系统的 .node 带进产物。
	const byPlatform = {
		darwin: ["@lydell/node-pty-darwin-arm64", "@lydell/node-pty-darwin-x64"],
		win32: ["@lydell/node-pty-win32-x64", "@lydell/node-pty-win32-arm64"],
		linux: ["@lydell/node-pty-linux-x64"],
	};
	const all = Object.values(byPlatform).flat();

	for (const [platform, expected] of Object.entries(byPlatform)) {
		const result = resolvePackagedNativeDependencies(new Set([platform]));
		assert.ok(result.required.includes("@lydell/node-pty"), `${platform} 产物缺少 node-pty 壳`);
		for (const dep of expected) {
			assert.ok(result.optional.includes(dep), `${platform} 产物缺少 ${dep}`);
			assert.ok(result.asarUnpack.includes(`node_modules/${dep}/**/*`), `${dep} 的 pty.node 没有被 unpack`);
		}
		for (const dep of all.filter((name) => !expected.includes(name))) {
			assert.ok(!result.optional.includes(dep), `${platform} 产物带上了别的系统的 ${dep}`);
		}
	}
});

test("stages every dependency the main bundle marks external", () => {
	// staging 漏掉任何一个 external 都是「打包后应用起不来」级别的故障（ws 曾如此），
	// 所以两个消费者必须来自同一份定义。
	const externals = resolveMainBundleExternals();
	const staged = new Set(
		["darwin", "win32", "linux"].flatMap((platform) => {
			const result = resolvePackagedNativeDependencies(new Set([platform]));
			return [...result.required, ...result.optional];
		}),
	);
	for (const dep of externals) {
		assert.ok(staged.has(dep), `${dep} 被标成 external 却没有任何平台会 stage 它`);
	}
});

test("keeps ws in every artifact and koffi only on Windows", () => {
	for (const platform of ["darwin", "win32", "linux"]) {
		const result = resolvePackagedNativeDependencies(new Set([platform]));
		assert.ok(result.required.includes("ws"), `${platform} 产物缺少 ws`);
	}
	assert.ok(resolvePackagedNativeDependencies(new Set(["win32"])).required.includes("koffi"));
	assert.ok(resolvePackagedNativeDependencies(new Set(["win32"])).asarUnpack.includes("node_modules/koffi/**/*"));
	for (const platform of ["darwin", "linux"]) {
		assert.ok(!resolvePackagedNativeDependencies(new Set([platform])).required.includes("koffi"));
	}
});

test("stages only the target platform's koffi prebuild", () => {
	const keep = createStagedDependencyFilter("koffi", ["win32-x64"]);
	assert.ok(keep("index.js"));
	assert.ok(keep("package.json"));
	assert.ok(keep("build/koffi/win32_x64"));
	assert.ok(keep("build/koffi/win32_x64/koffi.node"));
	for (const foreign of ["win32_arm64", "win32_ia32", "linux_x64", "darwin_arm64", "freebsd_x64"]) {
		assert.ok(!keep(`build/koffi/${foreign}`), `win32-x64 产物带上了 ${foreign}`);
	}

	const arm64 = createStagedDependencyFilter("koffi", ["win32-arm64"]);
	assert.ok(arm64("build/koffi/win32_arm64/koffi.node"));
	assert.ok(!arm64("build/koffi/win32_x64/koffi.node"));
});

test("drops debug symbols from every staged dependency", () => {
	const pty = createStagedDependencyFilter("@lydell/node-pty-win32-x64", ["win32-x64"]);
	assert.ok(!pty("conpty.pdb"));
	assert.ok(!pty("conpty_console_list.PDB"));
	assert.ok(pty("conpty.node"));
	assert.ok(pty("conpty/conpty.dll"));
	assert.ok(!createStagedDependencyFilter("koffi", ["win32-x64"])("build/koffi/win32_x64/koffi.pdb"));
});

test("keeps the musl fallback next to a Linux prebuild", () => {
	assert.deepEqual([...resolvePrebuildDirNames(["linux-x64"])], ["linux_x64", "musl_x64"]);
	assert.deepEqual([...resolvePrebuildDirNames(["darwin-arm64", "darwin-x64"])], ["darwin_arm64", "darwin_x64"]);
	assert.throws(() => resolvePrebuildDirNames(["win32"]), /invalid target platform tag/);
});

test("copies packages without a prebuild directory unchanged", () => {
	const keep = createStagedDependencyFilter("ws", ["win32-x64"]);
	assert.ok(keep("build/koffi/linux_x64/koffi.node"));
	assert.ok(keep("lib/websocket.js"));
});

test("keeps platform-specific packages external regardless of build target", () => {
	// bundle 只构建一份：按平台过滤 external 会把原生模块打进 bundle 直接构建失败。
	const externals = resolveMainBundleExternals();
	assert.ok(externals.includes("koffi"));
	assert.ok(externals.includes("@lydell/node-pty-win32-x64"));
});
