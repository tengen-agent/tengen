import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { buildGitSshLauncher } from "./build-git-ssh.mjs";
import { resolveBuildResourceFilters } from "./build-resource-filters.mjs";
import { validateDesktopBuildEnvironment } from "./desktop-build-environment.mjs";
import {
	DESKTOP_BUILD_OUTPUTS,
	findMissingMainOutputs,
	TENGEN_PLUGIN_FILE_ASSOCIATION,
} from "./desktop-packaging-layout.mjs";
import { LINUX_PACKAGE_METADATA, LINUX_RELEASE_TARGETS } from "./linux-packaging-contract.mjs";
import { loadBuildEnv } from "./load-build-env.mjs";
import { resolveInstalledPackageRoot } from "./installed-package-root.mjs";
import { resolveMacPackagingConfig } from "./mac-packaging-contract.mjs";
import { createStagedDependencyFilter, resolvePackagedNativeDependencies } from "./packaged-native-dependencies.mjs";
import { assertDefaultPackageExtraResources } from "./packaged-resource-contract.mjs";
import { resolveReleaseInfo } from "./resolve-release-info.mjs";
import {
	resolveSpeechInputBuildConfig,
	resolveSpeechInputTargetTags,
} from "./speech-input-build-config.js";
import {
	stageSystemPluginsFromArchives,
} from "./stage-system-plugins.mjs";
import { stageSystemSkills } from "./stage-system-skills.mjs";
import { stageSystemThemesFromArchives } from "./stage-system-themes.mjs";
import { stageWindowsSandboxBinaries } from "./windows-sandbox-packaging.mjs";

// 从 .env.<mode>/.env 注入构建期变量（如 TENGEN_TENANT），命令行内联优先。
const buildEnvMode = loadBuildEnv();
const buildEnvironment = validateDesktopBuildEnvironment({ env: process.env, mode: buildEnvMode });
const updatePublishConfig = buildEnvironment.updateConfig;
const pluginSelection = buildEnvironment.pluginSelection;
const macSigning = buildEnvironment.macSigning;

const projectRoot = join(import.meta.dirname, "..");
const buildStageDir = join(tmpdir(), "tengen-desktop-build");
const macPackaging = resolveMacPackagingConfig(
	macSigning,
	updatePublishConfig,
	join(buildStageDir, "build", "修复已损坏.app"),
);
const imGatewayDir = join(projectRoot, "..", "im-gateway");
const imGatewayDistDir = join(imGatewayDir, "dist");
const codingAgentDir = join(projectRoot, "..", "..", "packages", "coding-agent");
const cliAppDir = join(projectRoot, "..", "cli-host");
const runtimeCoreWindowsSandboxDir = join(projectRoot, "..", "..", "packages", "runtime-core", "sandbox", "bin");
const runtimeCoreSandboxDir = join(projectRoot, "..", "..", "packages", "runtime-core", "sandbox", "linux");
const cliLauncherSourceDir = join(projectRoot, "native", "cli-launcher");
const cliAppCompileTargets = {
	"darwin-arm64": { platformTag: "darwin-arm64", goos: "darwin", goarch: "arm64", binaryName: "tengen" },
	"darwin-x64": { platformTag: "darwin-x64", goos: "darwin", goarch: "amd64", binaryName: "tengen" },
	"linux-arm64": { platformTag: "linux-arm64", goos: "linux", goarch: "arm64", binaryName: "tengen" },
	"linux-x64": { platformTag: "linux-x64", goos: "linux", goarch: "amd64", binaryName: "tengen" },
	"win32-arm64": { platformTag: "win32-arm64", goos: "windows", goarch: "arm64", binaryName: "tengen.exe" },
	"win32-x64": { platformTag: "win32-x64", goos: "windows", goarch: "amd64", binaryName: "tengen.exe" },
};
const imGatewayTargetByPlatformTag = {
	"darwin-arm64": { arch: "arm64", os: "darwin" },
	"darwin-x64": { arch: "amd64", os: "darwin" },
	"linux-arm64": { arch: "arm64", os: "linux" },
	"linux-x64": { arch: "amd64", os: "linux" },
	"win32-arm64": { arch: "arm64", os: "windows" },
	"win32-x64": { arch: "amd64", os: "windows" },
};

// Resolve electron version from the workspace
const require = createRequire(import.meta.url);
const electronPkgPath = require.resolve("electron/package.json");
const electronVersion = JSON.parse(readFileSync(electronPkgPath, "utf8")).version;

// 正式发布以 apps/desktop/package.json 为唯一真源。本地更新闭环测试可用
// TENGEN_DESKTOP_BUILD_VERSION 生成更高版本产物，不修改源码版本或创建 tag。
const { version: packageVersion, desktopName } = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
const buildVersionOverride = process.env.TENGEN_DESKTOP_BUILD_VERSION?.trim();
const appVersion = buildVersionOverride || packageVersion;
if (!/^\d+\.\d+\.\d+$/.test(appVersion)) {
	throw new Error(`[prepare-pack] invalid desktop version: ${appVersion}`);
}
if (buildVersionOverride && buildVersionOverride !== packageVersion) {
	console.warn(`[prepare-pack] QA build version override: ${packageVersion} -> ${appVersion}`);
}
const releaseInfo =
	appVersion === packageVersion ? resolveReleaseInfo(join(projectRoot, "CHANGELOG.md"), appVersion) : undefined;

function resolveCliAppCompileTargets() {
	const rawTargets = process.env.TENGEN_CLI_TARGET_PLATFORMS ?? process.env.TENGEN_VENDOR_PLATFORM;
	const platformTags =
		typeof rawTargets === "string" && rawTargets.trim().length > 0
			? rawTargets
					.split(",")
					.map((value) => value.trim())
					.filter(Boolean)
			: [`${process.platform}-${process.arch}`];

	return platformTags.map((platformTag) => {
		const target = cliAppCompileTargets[platformTag];
		if (!target) {
			throw new Error(
				`[prepare-pack] unsupported cli-app platform ${platformTag}; expected one of ${Object.keys(
					cliAppCompileTargets,
				).join(", ")}`,
			);
		}
		return target;
	});
}

function resolvePlatformTagsFromEnv() {
	return resolveSpeechInputTargetTags(process.env);
}

function resolveImGatewayTargets() {
	return resolvePlatformTagsFromEnv().map((platformTag) => {
		const target = imGatewayTargetByPlatformTag[platformTag];
		if (!target) {
			throw new Error(
				`[prepare-pack] unsupported im-gateway platform ${platformTag}; expected one of ${Object.keys(
					imGatewayTargetByPlatformTag,
				).join(", ")}`,
			);
		}
		return target;
	});
}

function resolvePlatformFamilies() {
	const families = new Set();
	for (const platformTag of resolvePlatformTagsFromEnv()) {
		if (platformTag.startsWith("darwin-")) families.add("darwin");
		else if (platformTag.startsWith("linux-")) families.add("linux");
		else if (platformTag.startsWith("win32-")) families.add("win32");
		else {
			throw new Error(
				`[prepare-pack] unsupported platform ${platformTag}; expected darwin-*, linux-*, or win32-*`,
			);
		}
	}
	return families;
}

// 语音开关只决定是否编入 Windows x64 的识别宿主与麦克风入口；Sherpa 引擎与模型都不随包分发，
// 由用户在应用内按需下载（ADR-0164、ADR-0175）。显式的模型准备脚本仅保留给开发与实模型 smoke。
const speechInputBuildConfig = resolveSpeechInputBuildConfig({
	env: process.env,
	platformTags: resolvePlatformTagsFromEnv(),
});
console.log(
	speechInputBuildConfig.enabled
		? `[prepare-pack] speech input enabled for ${speechInputBuildConfig.platformTags.join(", ")} (engine and model installed on demand)`
		: speechInputBuildConfig.configuredEnabled
			? `[prepare-pack] speech input skipped for ${speechInputBuildConfig.platformTags.join(", ")}`
			: "[prepare-pack] speech input disabled by TENGEN_SPEECH_INPUT_ENABLED=false",
);

// 签名配置已经由统一构建环境检查解析；这里仅负责把结果映射到 builder 配置。
if (macSigning.mode === "unsigned") {
	console.log("[prepare-pack] macOS 签名凭据未配置，产出未签名包");
} else if (macSigning.mode === "adhoc") {
	console.log("[prepare-pack] macOS ad-hoc 签名，产出仅可手动更新的 DMG");
} else if (macSigning.notarize) {
	console.log(`[prepare-pack] macOS 签名与公证已启用（team=${macSigning.teamId}）`);
} else {
	console.warn(
		`[prepare-pack] macOS 已签名但跳过公证（team=${macSigning.teamId}，TENGEN_SKIP_NOTARIZE=1）——` +
			"仅供本地更新闭环，产物不可分发",
	);
}

function resolveSandboxResourceFilters() {
	const filters = new Set();
	const families = resolvePlatformFamilies();
	if (families.has("win32")) filters.add("windows/**/*");
	if (families.has("linux")) filters.add("linux/**/*");
	return [...filters];
}

// Copy externalized dependencies (not bundled by Vite due to ESM compatibility issues).
//
// Some packages (e.g. modern node-cron) restrict their `exports` map and no
// longer allow `require.resolve("<pkg>/package.json")`. Resolve the package's
// main entry first. Binary-only packages such as @lydell/node-pty-* have no
// JavaScript entry, so those fall back to package.json. In both cases, trim the
// resolved path back to the package root inside node_modules.
// 与 vite.main.config.ts 的 rollupOptions.external 保持同步。photon-node 在
// 主 bundle 被 external 后，代码里 createRequire("@silvia-odwyer/photon-node")
// 在 packaged AppImage 中找不到包就降级到原图（image-resize 早期日志的
// `Cannot find module '@silvia-odwyer/photon-node'` 即此），图片以原始分辨率
// 喂模型，长会话直接吃满主进程内存。把它复制进 staging/node_modules 让
// createRequire 真能 resolve 到，恢复图片缩放路径。photon-node 是纯 WASM、
// 无平台二进制差异，可安全跨平台打包。
//
// uiohook-napi（应用快照双键同按全局监听）同为被 external 的运行时原生模块，必须复制进 staging，
// 否则 packaged 环境 require 不到。依赖策略按目标产物平台选择，不按构建主机选择，避免把另一个
// 系统的原生包带入产物。Sherpa 语音引擎改为用户按需安装，不再随包分发（ADR-0175）。
const packagedNativeDependencies = resolvePackagedNativeDependencies(resolvePlatformFamilies());
const externalDeps = packagedNativeDependencies.required;
const optionalExternalDeps = packagedNativeDependencies.optional;

// Copy an external dep plus its full production-dependency closure into the
// staged node_modules. app-builder-lib 26's bun collector walks each package's
// declared `dependencies` and hard-fails when one is missing from the staged
// tree (e.g. uiohook-napi → node-gyp-build). Transitive deps are nested under the owner's node_modules so
// both the collector and runtime require() resolve them; the asarUnpack glob
// `node_modules/<dep>/**/*` then unpacks them alongside the native module.
// 复制时按目标平台裁掉包内用不到的文件（见 createStagedDependencyFilter）。
function stageDepTree(dep, sourceDir, destDir, seen = new Set()) {
	const keep = createStagedDependencyFilter(dep, resolvePlatformTagsFromEnv());
	cpSync(sourceDir, destDir, {
		recursive: true,
		filter: (source) => {
			const relativePath = relative(sourceDir, source).split(sep).join("/");
			return relativePath === "" || keep(relativePath);
		},
	});
	const pkg = JSON.parse(readFileSync(join(sourceDir, "package.json"), "utf8"));
	for (const transDep of Object.keys(pkg.dependencies ?? {})) {
		const key = `${dep}>${transDep}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const transDir = resolveInstalledPackageRoot(transDep, sourceDir);
		stageDepTree(transDep, transDir, join(destDir, "node_modules", transDep), seen);
	}
}

function toExternalDepInfo(dep) {
	const dir = resolveInstalledPackageRoot(dep, projectRoot);
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	if (typeof pkg.version !== "string" || !pkg.version) {
		throw new Error(`prepare-pack: ${dep} package.json is missing a version`);
	}
	return { dep, dir, version: pkg.version };
}

const externalDepInfos = externalDeps.map(toExternalDepInfo);
for (const dep of optionalExternalDeps) {
	try {
		externalDepInfos.push(toExternalDepInfo(dep));
	} catch {
		console.warn(`[prepare-pack] optional external dep ${dep} not resolvable on this host; skipping`);
	}
}

// 终端的 pty.node 按「平台-架构」拆包，同一 OS 的另一个架构在本机装不到，所以那些包
// 只能是 optional。但**本次目标**的那个必须在：缺了它应用照样启动，只是终端一开就报
// require 失败——这种故障只在安装包里复现，必须在构建阶段就拦下来。
function assertTerminalPtyBinaryStaged() {
	const staged = new Set(externalDepInfos.map((info) => info.dep));
	const missing = resolvePlatformTagsFromEnv()
		.map((platformTag) => `@lydell/node-pty-${platformTag}`)
		.filter((dep) => optionalExternalDeps.includes(dep) && !staged.has(dep));
	if (missing.length > 0) {
		throw new Error(
			`[prepare-pack] terminal PTY binary missing for this target: ${missing.join(", ")}. ` +
				`Install it on the build host (it ships as an optionalDependency of @lydell/node-pty).`,
		);
	}
}

assertTerminalPtyBinaryStaged();

function assertPackagedMainHasNoWorkspaceImports(mainOutputDir) {
	const workspaceImportPattern = /^\s*import(?:\s+.+\s+from)?\s+["']@tengen\//;
	const invalidImports = [];
	for (const fileName of readdirSync(mainOutputDir)) {
		if (!fileName.endsWith(".js")) continue;
		const lines = readFileSync(join(mainOutputDir, fileName), "utf8").split(/\r?\n/);
		for (const [index, line] of lines.entries()) {
			if (workspaceImportPattern.test(line)) invalidImports.push(`${fileName}:${index + 1}: ${line.trim()}`);
		}
	}
	if (invalidImports.length > 0) {
		throw new Error(
			"[prepare-pack] desktop main output contains external @tengen workspace imports. " +
				"Rebuild main with TENGEN_BUILD_ENV=production before packaging:\n" +
				invalidImports.join("\n"),
		);
	}
}

assertPackagedMainHasNoWorkspaceImports(join(projectRoot, "dist/main"));

const missingMainOutputs = findMissingMainOutputs(join(projectRoot, "dist/main"));
if (missingMainOutputs.length > 0) {
	throw new Error(
		`[prepare-pack] desktop main output is missing runtime files: ${missingMainOutputs.join(", ")}. ` +
			"Rebuild main (vite.main.config.ts emits them next to index.js) before packaging.",
	);
}

// Clean previous build stage
rmSync(buildStageDir, { recursive: true, force: true });
mkdirSync(buildStageDir, { recursive: true });

// Write the staged package metadata. Electron-builder decides which
// node_modules entries belong in app.asar from production dependencies, so
// externalized runtime deps must be declared here even though we copy them
// manually below.
const appPkg = {
	name: "tengen",
	version: appVersion,
	description: "Tengen Desktop App",
	author: LINUX_PACKAGE_METADATA.author,
	homepage: LINUX_PACKAGE_METADATA.homepage,
	license: LINUX_PACKAGE_METADATA.license,
	desktopName,
	type: "module",
	main: "main/index.js",
	dependencies: Object.fromEntries(externalDepInfos.map(({ dep, version }) => [dep, version])),
};
writeFileSync(join(buildStageDir, "package.json"), JSON.stringify(appPkg, null, "\t") + "\n");

// Copy build outputs
for (const { source, target } of DESKTOP_BUILD_OUTPUTS) {
	// OCR outputs are included in the same manifest so staging and runtime
	// resource checks cannot silently drift from the main app layout.
	cpSync(join(projectRoot, source), join(buildStageDir, target), { recursive: true });
}

// macOS DMG: 生成背景图（写入 repo build/，下面 cpSync 会一并带到 staging）。
// 仅 darwin host 跑；非 darwin 上即使存在 mac target，也不会真正出 dmg。
// 未签名构建保留修复助手；ad-hoc 和 Developer ID 都使用两图标版式。
if (process.platform === "darwin") {
	execFileSync(
		"node",
		[join(import.meta.dirname, "generate-dmg-background.js"), ...(macPackaging.includeRepairHelper ? [] : ["--two-icons"])],
		{ stdio: "inherit" },
	);
}

// Copy icons
cpSync(join(projectRoot, "build"), join(buildStageDir, "build"), { recursive: true });

// macOS DMG: 只为未签名布局生成「修复已损坏.app」，由 dmg.contents 引用。
if (process.platform === "darwin" && macPackaging.includeRepairHelper) {
	execFileSync(
		"node",
		[join(import.meta.dirname, "build-mac-repair-helper.js"), join(buildStageDir, "build")],
		{ stdio: "inherit" },
	);
}

// macOS appshot: swiftc 编译 "Tengen Computer Use.app" 直接落到 staging appshot/，
// 由 resolveExtraResources 带进 Resources/appshot/（filter "**/*" 递归带入
// .app bundle 内部结构）。仅 darwin host 可编译。
if (process.platform === "darwin") {
	execFileSync(
		"node",
		[join(import.meta.dirname, "build-appshot-helper.js"), "--out", join(buildStageDir, "appshot")],
		{ stdio: "inherit" },
	);
}

for (const { dep, dir } of externalDepInfos) {
	stageDepTree(dep, dir, join(buildStageDir, "node_modules", dep));
}

// =============================================================================
// im-gateway sidecar binaries (extraResources)
// =============================================================================
//
// Build the Go binaries for the requested target platform(s), then copy them
// into the staged Resources/im-gateway/ directory so electron-builder picks
// them up via extraResources. This intentionally avoids shell-specific Makefile
// logic so Windows packaging works the same way as POSIX hosts.

console.log("[prepare-pack] cross-building im-gateway sidecar...");
rmSync(imGatewayDistDir, { recursive: true, force: true });
mkdirSync(imGatewayDistDir, { recursive: true });

for (const target of resolveImGatewayTargets()) {
	const extension = target.os === "windows" ? ".exe" : "";
	const outputPath = join(imGatewayDistDir, `im-gateway-${target.os}-${target.arch}${extension}`);
	console.log(`  -> ${outputPath}`);
	try {
		execFileSync(process.platform === "win32" ? "go.exe" : "go", [
			"build",
			"-trimpath",
			"-ldflags",
			"-s -w -X main.version=dev",
			"-o",
			outputPath,
			"./cmd/im-gateway",
		], {
			cwd: imGatewayDir,
			env: {
				...process.env,
				CGO_ENABLED: "0",
				GOARCH: target.arch,
				GOOS: target.os,
			},
			stdio: "inherit",
		});
	} catch (err) {
		console.error("[prepare-pack] im-gateway cross-build failed");
		throw err;
	}
}

const stagedImGatewayDir = join(buildStageDir, "im-gateway");
mkdirSync(stagedImGatewayDir, { recursive: true });
if (existsSync(imGatewayDistDir)) {
	for (const file of readdirSync(imGatewayDistDir)) {
		if (!file.startsWith("im-gateway-")) continue;
		const src = join(imGatewayDistDir, file);
		const dest = join(stagedImGatewayDir, file);
		cpSync(src, dest);
		// Ensure executable bit is preserved (zip extraction sometimes
		// strips it; we set it explicitly so spawn() works after install).
		try {
			chmodSync(dest, 0o755);
		} catch {
			// best effort on Windows / FAT
		}
	}
} else {
	throw new Error(`im-gateway dist dir not found after cross-build: ${imGatewayDistDir}`);
}

// =============================================================================
// ssh-helper: remote-project helper binaries (extraResources) —— ADR-0124
// =============================================================================
//
// The helper runs on the REMOTE host of an SSH project, so its targets have
// nothing to do with the desktop platform being packaged: a Windows build of
// the app still needs the linux/arm64 helper to upload. Every supported remote
// platform therefore ships in every package (~3 MB each, static, CGO off).
//
// A missing helper is not fatal at runtime — remote projects fall back to plain
// `ssh exec` — but a packaging run that silently ships without it would turn
// "background tasks survive a disconnect" into a per-build lottery, so fail here.

const sshHelperDir = join(projectRoot, "..", "ssh-helper");
const SSH_HELPER_TARGETS = [
	{ os: "linux", arch: "amd64" },
	{ os: "linux", arch: "arm64" },
	{ os: "darwin", arch: "amd64" },
	{ os: "darwin", arch: "arm64" },
];

console.log("[prepare-pack] cross-building ssh-helper...");
const stagedSshHelperDir = join(buildStageDir, "ssh-helper");
rmSync(stagedSshHelperDir, { recursive: true, force: true });
for (const target of SSH_HELPER_TARGETS) {
	const outputDir = join(stagedSshHelperDir, `${target.os}-${target.arch}`);
	const outputPath = join(outputDir, "tengen-ssh-helper");
	mkdirSync(outputDir, { recursive: true });
	console.log(`  -> ${outputPath}`);
	try {
		execFileSync(
			process.platform === "win32" ? "go.exe" : "go",
			["build", "-trimpath", "-ldflags", "-s -w", "-o", outputPath, "./cmd/tengen-ssh-helper"],
			{
				cwd: sshHelperDir,
				env: { ...process.env, CGO_ENABLED: "0", GOARCH: target.arch, GOOS: target.os },
				stdio: "inherit",
			},
		);
	} catch (err) {
		console.error("[prepare-pack] ssh-helper cross-build failed");
		throw err;
	}
	try {
		chmodSync(outputPath, 0o755);
	} catch {
		// best effort on Windows / FAT; the desktop app chmods it again after upload
	}
}

// =============================================================================
// coding-agent runtime assets (extraResources)
// =============================================================================
//
// The bundled main-*.js (Vite output) contains `@tengen/coding-agent`'s JS
// but not its on-disk package tree. Stage the full dist plus metadata into
// Resources/coding-agent/. macOS/Linux agent-rpc-command.ts uses it as
// TENGEN_PACKAGE_DIR for assets; Windows additionally runs a bundled
// cli-app Runtime Selector via ELECTRON_RUN_AS_NODE because GUI Electron
// stdio is not reliable for RPC.
const stagedCodingAgentDir = join(buildStageDir, "coding-agent");
rmSync(stagedCodingAgentDir, { recursive: true, force: true });
mkdirSync(stagedCodingAgentDir, { recursive: true });
const codingAgentAssets = [
	"package.json",
	"banner.txt",
	"README.md",
	"CHANGELOG.md",
	"dist",
];
for (const rel of codingAgentAssets) {
	const src = join(codingAgentDir, rel);
	if (!existsSync(src)) {
		// banner / README / CHANGELOG are best-effort; theme + export-html
		// are required and would have failed the build at this point if
		// missing from the source repo.
		continue;
	}
	cpSync(src, join(stagedCodingAgentDir, rel), { recursive: true });
}
const bundledAgentRpcCli = join(stagedCodingAgentDir, "dist", "agent-rpc-cli.mjs");
console.log(`[prepare-pack] bundling Windows agent-rpc CLI -> ${bundledAgentRpcCli}`);
execFileSync(process.platform === "win32" ? "bun.exe" : "bun", [
	"build",
	join(cliAppDir, "src", "agent-rpc-cli.ts"),
	"--target",
	"node",
	"--format",
	"esm",
	"--outfile",
	bundledAgentRpcCli,
], {
	cwd: projectRoot,
	stdio: "inherit",
});
// Sanity-check the load-bearing files are actually in the stage dir.
const stagedThemeDir = join(stagedCodingAgentDir, "dist/modes/interactive/theme");
if (!existsSync(join(stagedThemeDir, "dark.json"))) {
	throw new Error(`coding-agent theme assets missing after stage: ${stagedThemeDir}`);
}
if (!existsSync(bundledAgentRpcCli)) {
	throw new Error(`bundled agent-rpc CLI missing after stage: ${bundledAgentRpcCli}`);
}

// =============================================================================
// tengen CLI app (extraResources)
// =============================================================================
//
// The agent-facing `tengen` command is @tengen/cli-host, not the desktop
// executable. Desktop writes ~/.tengen/agent/bin/tengen as a stable shim to
// Resources/cli-app/bin/<platform>/tengen[.exe].
//
// That binary is a ~2 MB Go launcher (native/cli-launcher) that runs the
// bundled CLI in Resources/coding-agent/dist/tengen-cli.mjs with Electron's own
// Node (ELECTRON_RUN_AS_NODE=1). A Bun --compile binary would ship a second
// ~100 MB JavaScript runtime next to Electron.
const stagedCliAppDir = join(buildStageDir, "cli-app");
rmSync(stagedCliAppDir, { recursive: true, force: true });
mkdirSync(stagedCliAppDir, { recursive: true });
cpSync(join(cliAppDir, "package.json"), join(stagedCliAppDir, "package.json"));
console.log("[prepare-pack] building cli-app...");
execFileSync(process.platform === "win32" ? "bun.exe" : "bun", ["run", "build"], {
	cwd: cliAppDir,
	stdio: "inherit",
});
const bundledTengenCli = join(stagedCodingAgentDir, "dist", "tengen-cli.mjs");
console.log(`[prepare-pack] bundling tengen CLI for Electron's Node -> ${bundledTengenCli}`);
execFileSync(process.platform === "win32" ? "bun.exe" : "bun", [
	join(cliAppDir, "scripts", "compile-standalone.mjs"),
	"--runtime",
	"node",
	"--outfile",
	bundledTengenCli,
], {
	cwd: projectRoot,
	stdio: "inherit",
});
for (const required of [bundledTengenCli, join(stagedCodingAgentDir, "dist", "photon_rs_bg.wasm")]) {
	if (!existsSync(required)) throw new Error(`[prepare-pack] bundled tengen CLI asset missing after stage: ${required}`);
}
for (const target of resolveCliAppCompileTargets()) {
	const stagedCliAppBinDir = join(stagedCliAppDir, "bin", target.platformTag);
	const stagedCliAppBinary = join(stagedCliAppBinDir, target.binaryName);
	const [platform, arch] = target.platformTag.split("-");
	buildGitSshLauncher(stagedCliAppBinDir, platform, arch);
	mkdirSync(stagedCliAppBinDir, { recursive: true });
	console.log(`[prepare-pack] building tengen CLI launcher (${target.platformTag}) -> ${stagedCliAppBinary}`);
	execFileSync(
		process.platform === "win32" ? "go.exe" : "go",
		["build", "-trimpath", "-ldflags", "-s -w", "-o", stagedCliAppBinary, "."],
		{
			cwd: cliLauncherSourceDir,
			env: { ...process.env, CGO_ENABLED: "0", GOOS: target.goos, GOARCH: target.goarch },
			stdio: "inherit",
		},
	);
	if (!existsSync(stagedCliAppBinary)) {
		throw new Error(`[prepare-pack] tengen CLI launcher missing after stage: ${stagedCliAppBinary}`);
	}
	try {
		chmodSync(stagedCliAppBinary, 0o755);
	} catch {
		// best effort on Windows / FAT
	}
}

// =============================================================================
// Sandbox binaries (extraResources)
// =============================================================================
//
// Sandbox executables live under Resources/sandbox/<platform>/ so the Electron
// main process can resolve them from process.resourcesPath after packaging.
const stagedSandboxDir = join(buildStageDir, "sandbox");
mkdirSync(stagedSandboxDir, { recursive: true });
if (resolvePlatformFamilies().has("win32")) {
	stageWindowsSandboxBinaries({
		sourceDir: runtimeCoreWindowsSandboxDir,
		destinationDir: join(stagedSandboxDir, "windows"),
	});
}

if (existsSync(runtimeCoreSandboxDir)) {
	const stagedLinuxSandboxDir = join(stagedSandboxDir, "linux");
	mkdirSync(stagedLinuxSandboxDir, { recursive: true });
	cpSync(runtimeCoreSandboxDir, stagedLinuxSandboxDir, { recursive: true });

	for (const arch of readdirSync(stagedLinuxSandboxDir)) {
		const binaryPath = join(stagedLinuxSandboxDir, arch, "bwrap");
		if (!existsSync(binaryPath)) continue;
		try {
			chmodSync(binaryPath, 0o755);
		} catch {
			// best effort on Windows / FAT
		}
	}
}

// Node.js / Python 不再随包内置（ADR-0165）：默认包不 stage vendor 目录，应用启动也不
// seed、不下载。TENGEN_VENDOR_PLATFORM 仍是目标平台标签之一，继续供 CLI、IM gateway、
// 原生依赖与语音能力的目标解析使用（见 resolvePlatformTagsFromEnv），构建矩阵不变。

// =============================================================================
// 系统插件（extraResources）—— ADR-0024
// =============================================================================
//
// build:presets 已为每个 preset 生成 release/<id>-<version>.tengenpkg。打包阶段只消费
// zip 制品，校验后解压到 Resources/system-plugins/<id>/，不读取源码 dist。
// 按 profile + 租户筛选打包进 App 的系统插件。
console.log(
	`[prepare-pack] 系统插件 profile=${pluginSelection.profile ?? "(未配置)"}，租户=${pluginSelection.name ?? "(未配置)"}：${
		pluginSelection.pluginIds ? [...pluginSelection.pluginIds].join(", ") : "(全部 preset)"
	}`,
);
stageSystemPluginsFromArchives(join(buildStageDir, "system-plugins"), "prepare-pack", {
	pluginIds: pluginSelection.pluginIds ?? undefined,
});
stageSystemThemesFromArchives(join(buildStageDir, "system-themes"), "prepare-pack");
stageSystemSkills(join(buildStageDir, "system-skills"), "prepare-pack");

// =============================================================================
// 当前版本发布说明（extraResources）
// =============================================================================
//
// 「查看当前版本功能」离线读取 Resources/release-notes/v<版本>.md，内容与 GitHub Release
// 正文一致。缺文件（如 QA 覆盖版本号）只告警：对话框会显示「暂无版本介绍」，不阻断打包。
const stagedReleaseNotesDir = join(buildStageDir, "release-notes");
rmSync(stagedReleaseNotesDir, { recursive: true, force: true });
mkdirSync(stagedReleaseNotesDir, { recursive: true });
const releaseNoteSource = join(projectRoot, "..", "..", ".github", "release-notes", `v${appVersion}.md`);
if (existsSync(releaseNoteSource)) {
	cpSync(releaseNoteSource, join(stagedReleaseNotesDir, `v${appVersion}.md`));
} else {
	console.warn(`[prepare-pack] release note not found, skipping: ${releaseNoteSource}`);
}

function resolveExtraResources() {
	const extraResources = [
		{
			from: "im-gateway",
			to: "im-gateway",
			filter: ["im-gateway-*"],
		},
		{
			from: "ssh-helper",
			to: "ssh-helper",
			filter: ["**/*"],
		},
		{
			from: "coding-agent",
			to: "coding-agent",
			filter: ["**/*", "!**/*.map"],
		},
		{
			from: "cli-app",
			to: "cli-app",
			filter: ["**/*"],
		},
		{
			from: "system-plugins",
			to: "system-plugins",
			filter: ["**/*"],
		},
		{
			from: "system-skills",
			to: "system-skills",
			filter: ["**/*"],
		},
		{
			from: "system-themes",
			to: "system-themes",
			filter: ["**/*"],
		},
		{
			from: "release-notes",
			to: "release-notes",
			filter: ["**/*"],
		},
		{
			from: "build",
			to: "build",
			filter: resolveBuildResourceFilters(resolvePlatformFamilies()),
		},
	];
	const sandboxFilters = resolveSandboxResourceFilters();
	if (sandboxFilters.length > 0) {
		extraResources.push({
			from: "sandbox",
			to: "sandbox",
			filter: sandboxFilters,
		});
	}
	// "Tengen Computer Use.app" 仅 darwin 目标需要，且仅 darwin host 能编译（见上方 staging）。
	if (resolvePlatformFamilies().has("darwin") && process.platform === "darwin") {
		extraResources.push({
			from: "appshot",
			to: "appshot",
			filter: ["**/*"],
		});
	}
	return extraResources;
}

// 默认包不分发语音模型，也不内置 Node.js / Python（ADR-0164、ADR-0165）。登记这些目录
// 在写 builder 配置前即失败；真实产物布局再由 after-pack.mjs 复核。
const extraResources = resolveExtraResources();
assertDefaultPackageExtraResources(extraResources);

// Write electron-builder config
const builderConfig = {
	appId: "com.tengen.desktop",
	productName: "Tengen",
	executableName: "Tengen",
	afterPack: join(projectRoot, "scripts", "after-pack.mjs"),
	electronVersion,
	electronLanguages: ["zh-CN", "en-US"],
	npmRebuild: false,
	publish: macPackaging.publish,
	...(releaseInfo ? { releaseInfo } : {}),
	files: ["**/*", ...extraResources.map(({ from }) => `!${from}/**/*`)],
	protocols: {
		name: "Tengen",
		schemes: ["tengen"],
	},
	fileAssociations: [TENGEN_PLUGIN_FILE_ASSOCIATION],
	mac: {
		...macPackaging.mac,
		category: "public.app-category.productivity",
		// .icon 是 Icon Composer 产物：打包时 actool 编出 Assets.car，由系统绘制 macOS 26 的玻璃高光与遮罩，
		// 同时生成 icns 给旧系统兜底。需要 Xcode 26+。
		icon: "build/icon.icon",
		// 用户的本地模型（Ollama / LM Studio / vLLM 等）通常监听在局域网
		// 明文 HTTP（http://192.168.x.x:port）。macOS 14+ 的 TCC 与 ATS 默认
		// 会静默拦截这种请求，表现为 Finder 双击启动后随机出现 "Connection
		// error."，而从终端启动 Tengen 时 launchd context 不同会偶发放行。
		// 三个 key 缺一不可：
		//   - NSAppTransportSecurity.NSAllowsLocalNetworking：放开局域网明文 HTTP
		//   - NSLocalNetworkUsageDescription：macOS 14+ 触发本地网络权限弹窗
		//   - NSBonjourServices：协助 TCC 识别 app 需要本地网络访问
		extendInfo: {
			NSAppTransportSecurity: {
				NSAllowsLocalNetworking: true,
			},
			NSLocalNetworkUsageDescription:
				"Tengen 需要访问本地网络以连接你在局域网内运行的 AI 模型服务（如 Ollama、LM Studio、vLLM 等）。",
			NSBonjourServices: ["_http._tcp", "_https._tcp"],
		},
	},
	// DMG 视觉与图标布局。详见 docs/adr/0003-dmg-repair-helper.md。
	// 坐标以 @1x 660×440 为准；背景图 build/background.png 与 build/background@2x.png
	// 由 scripts/generate-dmg-background.js 在 prebuild 阶段生成（两种版式的图标
	// 位置必须与那里的 ICON_CENTERS_X_2X 对齐）。
	dmg: {
		...macPackaging.dmg,
		background: "build/background.png",
		window: { width: 660, height: 440 },
		iconSize: 100,
		iconTextSize: 12,
	},
	win: {
		target: ["dir"],
		artifactName: "${productName}-${version}-win-${arch}.${ext}",
		icon: "build/icon.ico",
	},
	linux: {
		target: LINUX_RELEASE_TARGETS,
		syncDesktopName: true,
		category: "Utility",
		description: "Tengen AI agent desktop application",
		icon: "build/icon.png",
		maintainer: LINUX_PACKAGE_METADATA.maintainer,
		synopsis: "AI agent desktop application",
		vendor: LINUX_PACKAGE_METADATA.vendor,
	},
	// Sidecar binaries are picked up from the staged ./im-gateway dir
	// (populated above by the cross-build step).
	extraResources,
	directories: {
		output: join(projectRoot, "release"),
	},
	asar: true,
	disableSanityCheckAsar: resolvePlatformFamilies().has("win32"),
	// photon-node 是 createRequire 加载的 external 包，其 photon_rs_bg.wasm
	// 通过 readFileSync(__dirname + "/photon_rs_bg.wasm") 读取。asar 虚拟
	// 文件系统对 readFileSync 透明，但 wasm 这类二进制在部分 Electron 版本
	// 上偶尔出问题（photon.ts 已经有 fallback paths 兜底，但能避免就避免）。
	// 直接 unpack 到 app.asar.unpacked/，让 wasm 落到真实文件系统。
	//
// uiohook-napi / Sherpa-ONNX 加载预编译 .node。
	// dlopen 无法从 asar 虚拟文件系统加载原生模块，必须整包 unpack 到真实磁盘，
	// 否则 packaged 环境 require 即失败。
	//
	// OCR runner 包含稳定且可高度压缩的 WASM / ONNX 资源。将其放入
	// app.asar.unpacked 后 Electron 仍可透明读取，同时 Windows Inno 能按文件
	// 使用 LZMA2 压缩，避免未压缩的 app.asar 直接抬高完整安装包体积。
	asarUnpack: [
		"ocr-runner/**/*",
		...packagedNativeDependencies.asarUnpack,
	],
};
writeFileSync(join(buildStageDir, "electron-builder.json"), JSON.stringify(builderConfig, null, "\t") + "\n");

console.log(`build staged at: ${buildStageDir}`);
