/**
 * 默认安装包的资源合同（ADR-0164 / ADR-0175 语音模型与引擎按需安装、ADR-0176 OCR 引擎按需安装、
 * ADR-0165 Node.js / Python 本机优先）。
 *
 * 默认包只携带可启动的 Tengen，不携带语音模型数据与 Sherpa-ONNX 语音引擎、OCR 的 onnxruntime-web
 * wasm 与 ONNX 模型，也不携带 Node.js / Python 解释器归档或解压目录。它们由用户按需安装到 Tengen 用户目录。
 * 这里同时服务两层检查：
 * 1. prepare-pack 写 electron-builder 配置前，拒绝把这些目录登记为 extraResources；
 * 2. electron-builder afterPack 阶段检查真实产物布局，确认禁用目录与按需原生依赖都不存在。
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	DEBUG_SYMBOL_FILE_PATTERN,
	listPrebuildDirectories,
	ON_DEMAND_NATIVE_DEPENDENCIES,
	resolvePrebuildDirNames,
} from "./packaged-native-dependencies.mjs";

/** 默认包中不得出现的 Resources 顶层目录：语音模型数据与 Node/Python vendor。 */
export const DEFAULT_PACKAGE_FORBIDDEN_RESOURCE_DIRS = Object.freeze(["speech-models", "vendor"]);

// builder-util Arch 枚举：ia32=0, x64=1, armv7l=2, arm64=3, universal=4。
const ARCH_BY_BUILDER_ARCH = Object.freeze({ 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64", 4: "universal" });

function normalizeResourceRoot(value) {
	return typeof value === "string" ? value.replaceAll("\\", "/").replace(/^\.\//, "").split("/")[0] : "";
}

/**
 * 返回 extraResources 中违反默认包合同的条目说明。`from`（staging 来源）与
 * `to`（Resources 目标）任一命中禁用目录都算违规，避免改名绕过。
 */
export function findForbiddenExtraResources(extraResources) {
	const violations = [];
	for (const entry of extraResources ?? []) {
		for (const field of ["from", "to"]) {
			const root = normalizeResourceRoot(entry?.[field]);
			if (DEFAULT_PACKAGE_FORBIDDEN_RESOURCE_DIRS.includes(root)) {
				violations.push(`default package must not register extraResources ${field}=${entry[field]}`);
			}
		}
	}
	return violations;
}

export function assertDefaultPackageExtraResources(extraResources) {
	const violations = findForbiddenExtraResources(extraResources);
	if (violations.length > 0) {
		throw new Error(`[packaged-resource-contract] ${violations.join("; ")}`);
	}
}

/**
 * 读取 app.asar 的头部 JSON（Chromium Pickle 布局）：
 * [u32 4][u32 headerPickleSize] + [u32 payloadSize][u32 jsonLength][json…]。
 */
export function readAsarHeader(asarPath) {
	const fd = openSync(asarPath, "r");
	try {
		const sizeBuffer = Buffer.alloc(8);
		if (readSync(fd, sizeBuffer, 0, 8, 0) !== 8) throw new Error(`truncated asar size header: ${asarPath}`);
		const headerPickleSize = sizeBuffer.readUInt32LE(4);
		const headerBuffer = Buffer.alloc(headerPickleSize);
		if (readSync(fd, headerBuffer, 0, headerPickleSize, 8) !== headerPickleSize) {
			throw new Error(`truncated asar header: ${asarPath}`);
		}
		const jsonLength = headerBuffer.readUInt32LE(4);
		if (jsonLength > headerPickleSize - 8) throw new Error(`invalid asar header length: ${asarPath}`);
		return JSON.parse(headerBuffer.toString("utf8", 8, 8 + jsonLength));
	} finally {
		closeSync(fd);
	}
}

export function asarHeaderHasPath(header, relativePath) {
	let node = header;
	for (const segment of relativePath.split("/")) {
		node = node?.files?.[segment];
		if (!node) return false;
	}
	return true;
}

function findFilesOnDisk(directory, pattern, prefix, found) {
	if (!existsSync(directory)) return found;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const relativePath = `${prefix}${entry.name}`;
		if (entry.isDirectory()) findFilesOnDisk(join(directory, entry.name), pattern, `${relativePath}/`, found);
		else if (pattern.test(entry.name)) found.push(relativePath);
	}
	return found;
}

function findFilesInAsarHeader(node, pattern, prefix, found) {
	for (const [name, child] of Object.entries(node?.files ?? {})) {
		const relativePath = `${prefix}${name}`;
		if (child?.files) findFilesInAsarHeader(child, pattern, `${relativePath}/`, found);
		else if (pattern.test(name)) found.push(relativePath);
	}
	return found;
}

/** 调试符号不应进入安装包：asar 内与 app.asar.unpacked 都检查。 */
function findDebugSymbols(resourcesDir, header) {
	const files = new Set([
		...findFilesInAsarHeader(header, DEBUG_SYMBOL_FILE_PATTERN, "", []),
		...findFilesOnDisk(join(resourcesDir, "app.asar.unpacked"), DEBUG_SYMBOL_FILE_PATTERN, "", []),
	]);
	return [...files].sort().map((file) => `package must not contain debug symbols: ${file}`);
}

/** OCR 引擎按需安装（ADR-0176）：onnxruntime-web 的 wasm 与 ONNX 模型不得进入任何产物。 */
const ON_DEMAND_OCR_ASSET_PATTERN = /^(?:ort-wasm.*\.(?:mjs|wasm)|ppocrv5_(?:det\.onnx|rec\.onnx|dict\.txt))$/i;

function findOnDemandOcrAssets(resourcesDir, header) {
	const files = new Set([
		...findFilesInAsarHeader(header, ON_DEMAND_OCR_ASSET_PATTERN, "", []),
		...findFilesOnDisk(join(resourcesDir, "app.asar.unpacked"), ON_DEMAND_OCR_ASSET_PATTERN, "", []),
		...findFilesOnDisk(join(resourcesDir, "ocr-runner"), ON_DEMAND_OCR_ASSET_PATTERN, "ocr-runner/", []),
	]);
	return [...files].sort().map((file) => `package must not contain ${file}; the OCR engine is installed on demand`);
}

/** `tengen` CLI 是 Go 启动器 + Electron-as-Node 运行的 bundle；超过这个体积说明又嵌进了一份 JS 运行时。 */
export const CLI_LAUNCHER_MAX_BYTES = 16 * 1024 * 1024;
export const CLI_BUNDLE_RELATIVE_PATH = "coding-agent/dist/tengen-cli.mjs";

export function cliLauncherRelativePath(platformTag) {
	return `cli-app/bin/${platformTag}/${platformTag.startsWith("win32-") ? "tengen.exe" : "tengen"}`;
}

export function gitSshResourcePaths(platformTag) {
	const directory = `cli-app/bin/${platformTag}`;
	return [`${directory}/${platformTag.startsWith("win32-") ? "tengen-git-ssh.exe" : "tengen-git-ssh"}`, `${directory}/git-ssh-client.cjs`];
}

function findCliLauncherViolations(resourcesDir, platformTag) {
	const violations = [];
	const launcher = cliLauncherRelativePath(platformTag);
	const launcherPath = join(resourcesDir, ...launcher.split("/"));
	if (!existsSync(launcherPath) || !statSync(launcherPath).isFile()) {
		violations.push(`${platformTag} package is missing the tengen CLI launcher Resources/${launcher}`);
	} else if (statSync(launcherPath).size > CLI_LAUNCHER_MAX_BYTES) {
		violations.push(
			`Resources/${launcher} is ${statSync(launcherPath).size} bytes; the tengen CLI must run on Electron's Node instead of embedding a JavaScript runtime`,
		);
	}
	if (!existsSync(join(resourcesDir, ...CLI_BUNDLE_RELATIVE_PATH.split("/")))) {
		violations.push(`${platformTag} package is missing the bundled tengen CLI Resources/${CLI_BUNDLE_RELATIVE_PATH}`);
	}
	for (const resource of gitSshResourcePaths(platformTag)) {
		const path = join(resourcesDir, ...resource.split("/"));
		if (!existsSync(path) || !statSync(path).isFile()) {
			violations.push(`${platformTag} package is missing the Git SSH resource Resources/${resource}`);
		}
	}
	return violations;
}

/** 带多平台预编译目录的依赖只能保留本次产物平台的那一份。 */
function findForeignPrebuilds(resourcesDir, platformTag) {
	const kept = resolvePrebuildDirNames([platformTag]);
	const violations = [];
	for (const { name, prebuildDir } of listPrebuildDirectories()) {
		const directory = join(resourcesDir, "app.asar.unpacked", "node_modules", ...name.split("/"), ...prebuildDir.split("/"));
		if (!existsSync(directory)) continue;
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (entry.isDirectory() && !kept.has(entry.name)) {
				violations.push(`${platformTag} package must not contain node_modules/${name}/${prebuildDir}/${entry.name}`);
			}
		}
	}
	return violations;
}

/**
 * 检查已打包产物的 Resources 目录。传入 `platformTag` 时同时检查原生依赖没有混入其他平台的
 * 预编译二进制，以及 `tengen` CLI 的启动器与 bundle。
 */
export function findPackagedResourceViolations({ resourcesDir, platformTag }) {
	const violations = [];
	for (const directory of DEFAULT_PACKAGE_FORBIDDEN_RESOURCE_DIRS) {
		if (existsSync(join(resourcesDir, directory))) {
			violations.push(`default package must not contain Resources/${directory}`);
		}
	}

	const asarPath = join(resourcesDir, "app.asar");
	if (!existsSync(asarPath) || !statSync(asarPath).isFile()) {
		violations.push("packaged Resources/app.asar is missing");
		return violations;
	}
	const header = readAsarHeader(asarPath);
	for (const dependency of ON_DEMAND_NATIVE_DEPENDENCIES) {
		const modulePath = `node_modules/${dependency}`;
		const unpackedDir = join(resourcesDir, "app.asar.unpacked", ...modulePath.split("/"));
		if (asarHeaderHasPath(header, modulePath) || existsSync(unpackedDir)) {
			violations.push(`default package must not contain ${modulePath}; it is installed on demand`);
		}
	}
	violations.push(...findDebugSymbols(resourcesDir, header));
	violations.push(...findOnDemandOcrAssets(resourcesDir, header));
	if (platformTag) {
		violations.push(...findForeignPrebuilds(resourcesDir, platformTag));
		// universal 不是发布目标：运行时按 darwin-<真实架构> 找启动器，这里不替它约定布局。
		if (!platformTag.endsWith("-universal")) {
			violations.push(...findCliLauncherViolations(resourcesDir, platformTag));
		}
	}
	return violations;
}

export function resolvePlatformTagFromBuilderContext({ electronPlatformName, arch }) {
	const archName = ARCH_BY_BUILDER_ARCH[arch];
	if (!archName) throw new Error(`[packaged-resource-contract] unsupported builder architecture: ${arch}`);
	return `${electronPlatformName}-${archName}`;
}

export function resolvePackagedResourcesDir({ appOutDir, electronPlatformName, productFilename }) {
	if (electronPlatformName === "darwin" || electronPlatformName === "mas") {
		return join(appOutDir, `${productFilename}.app`, "Contents", "Resources");
	}
	return join(appOutDir, "resources");
}
