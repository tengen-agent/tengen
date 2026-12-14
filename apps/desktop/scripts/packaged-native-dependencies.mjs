/**
 * 主进程 bundle 之外的运行时依赖，唯一事实源。
 *
 * 这里的每个包都必须同时满足两件事，缺一个都会在打包产物里炸：
 * 1. 被 Vite 标成 external（不进 bundle）；
 * 2. 被 prepare-pack 复制进 staging/node_modules 并写入 staged package.json 的
 *    dependencies，否则 app.asar 里根本没有这个包，主进程一 import 就是
 *    ERR_MODULE_NOT_FOUND，应用直接起不来。
 *
 * 以前这两份清单分别写在 vite.main.config.ts 和本文件里靠注释「保持同步」，
 * 结果新增 external 时漏掉 staging 就成了必然（ws 即如此）。现在两边都从这里读。
 */

const DEFINITIONS = [
	{ name: "@silvia-odwyer/photon-node", platforms: "all", unpack: true },
	{ name: "builder-util-runtime", platforms: "all", unpack: false },
	{ name: "electron-updater", platforms: "all", unpack: false },
	// JSX 编辑时才加载；解析器的 CommonJS 初始化需要 __filename，不能内联进 ESM 主进程。
	{ name: "@typescript/typescript6", platforms: "all", unpack: false },
	{ name: "uiohook-napi", platforms: "all", unpack: true },
	// 远程接入的中继连接（desktop-websocket）在主进程顶层静态 import，必须随包分发。
	// 纯 JS，无平台差异，也不需要 unpack。
	{ name: "ws", platforms: "all", unpack: false },
	// Windows 远程输入注入通过 koffi 调用 user32.dll：原生模块（dlopen），必须 unpack。
	// 只有 win32 产物会走到这条路径（createRequire 懒加载）。
	// npm 包自带 18 个平台的预编译 koffi.node（约 25 MB），只留本次目标平台那一份。
	{ name: "koffi", platforms: ["win32"], unpack: true, prebuildDir: "build/koffi" },
	// 底部面板终端的 PTY。`@lydell/node-pty` 本身是纯 JS 壳，真正的 pty.node 在按
	// 平台+架构拆分的包里，而 prepare-pack 的 stageDepTree 只走 `dependencies`、
	// 不走 `optionalDependencies`——所以每个平台包都必须在这里显式声明，否则打出来的
	// 应用里只有壳，require 到二进制就失败。
	{ name: "@lydell/node-pty", platforms: "all", unpack: false },
	// 同一 OS 的两个架构都列上（platforms 只区分 OS，不区分 arch），但标成 optional：
	// 发布矩阵里每个架构都在同架构 runner 上原生构建，另一个架构的包本机装不到，
	// 对该产物也不需要。真正该有的那个缺失时由 verify-packaging-contract 拦下。
	{ name: "@lydell/node-pty-darwin-arm64", platforms: ["darwin"], unpack: true, optional: true },
	{ name: "@lydell/node-pty-darwin-x64", platforms: ["darwin"], unpack: true, optional: true },
	{ name: "@lydell/node-pty-linux-x64", platforms: ["linux"], unpack: true, optional: true },
	{ name: "@lydell/node-pty-win32-x64", platforms: ["win32"], unpack: true, optional: true },
	{ name: "@lydell/node-pty-win32-arm64", platforms: ["win32"], unpack: true, optional: true },
];

/**
 * 改为按需下载、不得再随安装包分发的原生依赖（产物检查见 packaged-resource-contract）。
 * Sherpa-ONNX 语音引擎由用户在应用内安装到 Tengen 用户目录（ADR-0175）。
 */
export const ON_DEMAND_NATIVE_DEPENDENCIES = Object.freeze(["sherpa-onnx-win-x64"]);

function matchesPlatform(definition, platformFamilies) {
	return definition.platforms === "all" || definition.platforms.some((platform) => platformFamilies.has(platform));
}

/**
 * Resolve runtime dependencies from target platforms, never from the build host.
 * This keeps cross-built artifacts free of native libraries for other systems.
 */
export function resolvePackagedNativeDependencies(platformFamilies) {
	const selected = DEFINITIONS.filter((definition) => matchesPlatform(definition, platformFamilies));
	return {
		required: selected.filter((definition) => !definition.optional).map((definition) => definition.name),
		optional: selected.filter((definition) => definition.optional).map((definition) => definition.name),
		asarUnpack: selected
			.filter((definition) => definition.unpack)
			.map((definition) => `node_modules/${definition.name}/**/*`),
	};
}

/** 运行时用不到、只给调试器用的符号文件（node-pty Windows 包里的 conpty*.pdb 约 10 MB）。 */
export const DEBUG_SYMBOL_FILE_PATTERN = /\.pdb$/i;

/**
 * koffi 的预编译目录名
 * `musl_<arch>`，两者都要保留。
 */
export function resolvePrebuildDirNames(platformTags) {
	const names = new Set();
	for (const tag of platformTags) {
		const separator = tag.indexOf("-");
		if (separator <= 0) throw new Error(`invalid target platform tag: ${tag}`);
		const platform = tag.slice(0, separator);
		const arch = tag.slice(separator + 1);
		names.add(`${platform}_${arch}`);
		if (platform === "linux") names.add(`musl_${arch}`);
	}
	return names;
}

/**
 * 返回复制某个依赖进 staging 时的文件过滤器，参数是相对包根目录、以 `/` 分隔的路径。
 * 目录返回 false 时整棵子树都不复制。过滤只按目标平台决定，不看构建主机。
 */
export function createStagedDependencyFilter(dependencyName, platformTags) {
	const definition = DEFINITIONS.find((candidate) => candidate.name === dependencyName);
	const prebuildDir = definition?.prebuildDir;
	const keptPrebuilds = resolvePrebuildDirNames(platformTags);
	return (relativePath) => {
		if (DEBUG_SYMBOL_FILE_PATTERN.test(relativePath)) return false;
		if (!prebuildDir || !relativePath.startsWith(`${prebuildDir}/`)) return true;
		const prebuildName = relativePath.slice(prebuildDir.length + 1).split("/")[0];
		return keptPrebuilds.has(prebuildName);
	};
}

/** 已打包产物中每个带预编译目录的依赖：after-pack 用它确认没有混入其他平台的二进制。 */
export function listPrebuildDirectories() {
	return DEFINITIONS.filter((definition) => definition.prebuildDir).map(({ name, prebuildDir }) => ({
		name,
		prebuildDir,
	}));
}

/**
 * Vite 主进程构建要标成 external 的包名。
 *
 * 与 staging 不同，这里**不按平台过滤**：bundle 只构建一份，平台专属的包
 * （koffi、各平台的 node-pty 二进制）在代码里是懒加载或平台分支，标成 external 后
 * 非目标平台的产物只是没有这个包，不会被 import 到。按平台过滤反而会把它们
 * 打进 bundle，在解析原生模块时直接构建失败。
 */
export function resolveMainBundleExternals() {
	return DEFINITIONS.map((definition) => definition.name);
}
