// electron-builder afterPack 入口：先按默认包资源合同检查真实产物布局，再执行
// Windows 版本目录重排。检查必须在重排之前，此时三平台都还是 electron-builder
// 的标准布局（Windows/Linux 为 <appOutDir>/resources，macOS 为 .app/Contents/Resources）。
import {
	findPackagedResourceViolations,
	resolvePackagedResourcesDir,
	resolvePlatformTagFromBuilderContext,
} from "./packaged-resource-contract.mjs";

/** 平台取本次真实产物，而不是构建主机。 */
export function verifyPackagedResourcesForContext(context) {
	const platformTag = resolvePlatformTagFromBuilderContext(context);
	const resourcesDir = resolvePackagedResourcesDir({
		appOutDir: context.appOutDir,
		electronPlatformName: context.electronPlatformName,
		productFilename: context.packager?.appInfo?.productFilename,
	});
	const violations = findPackagedResourceViolations({ resourcesDir, platformTag });
	if (violations.length > 0) {
		throw new Error(
			`[after-pack] ${platformTag} package violates the default resource contract:\n- ${violations.join("\n- ")}`,
		);
	}
	console.log(`[after-pack] ${platformTag} resources verified`);
}

export default async function afterPack(context) {
	verifyPackagedResourcesForContext(context);
	if (context.electronPlatformName !== "win32") return;

	// 资源合同在只 checkout、不安装 workspace 依赖的 CI job 中运行。
	const { default: windowsVersionLayout } = await import("./windows-version-layout.mjs");
	await windowsVersionLayout(context);
}
