import { dirname, join } from "node:path";
import { getAgentDir } from "@tengen/coding-agent/config";
import manifest from "./manifest.json";

export type RuntimeType = "node" | "python";

export interface PlatformEntry {
	filename: string;
	dir: string;
	archive: "tar.gz" | "zip";
	sha256: string;
}

/** MinGit 归档不带顶层目录，下载后按 sha256 校验。 */
export interface GitPlatformEntry {
	filename: string;
	sha256: string;
}

export interface RuntimeManifest {
	node: { version: string; sources: string[]; platforms: Record<string, PlatformEntry> };
	python: { version: string; release: string; sources: string[]; platforms: Record<string, PlatformEntry> };
	git: { version: string; tag: string; sources: string[]; platforms: Record<string, GitPlatformEntry> };
}

export const RUNTIME_MANIFEST = manifest as unknown as RuntimeManifest;

/**
 * 当前平台标识，形如 `darwin-arm64` / `win32-x64`，与 manifest.platforms 的键一致。
 * 直接用 Node 的 process.platform / process.arch，不做规范化——manifest 键就按这个约定写。
 */
export function currentPlatformTag(): string {
	return `${process.platform}-${process.arch}`;
}

/** 取当前平台的某运行时条目；平台不支持时返回 undefined。 */
export function platformEntry(type: RuntimeType): PlatformEntry | undefined {
	return RUNTIME_MANIFEST[type].platforms[currentPlatformTag()];
}

export function runtimeVersion(type: RuntimeType): string {
	return RUNTIME_MANIFEST[type].version;
}

/** ~/.tengen —— 与 coding-agent 的 agent 目录同根，尊重 TENGEN_CODING_AGENT_DIR 覆盖。 */
export function tengenRootDir(): string {
	return dirname(getAgentDir());
}

/** ~/.tengen/runtimes —— [[托管运行时]] 落地根目录。 */
export function runtimesDir(): string {
	return join(tengenRootDir(), "runtimes");
}

/** 某运行时某版本的安装目录：~/.tengen/runtimes/<type>/<version>/ */
export function installDir(type: RuntimeType, version: string = runtimeVersion(type)): string {
	return join(runtimesDir(), type, version);
}

/**
 * 运行时可执行文件所在的 bin 目录(用于 PATH 前置)。
 * - unix: <install>/bin
 * - windows: node 在安装根、python 在根 + Scripts
 */
export function binDirsFor(type: RuntimeType, version: string = runtimeVersion(type)): string[] {
	const root = installDir(type, version);
	if (process.platform === "win32") {
		return type === "python" ? [root, join(root, "Scripts")] : [root];
	}
	return [join(root, "bin")];
}

/** 运行时主可执行文件的绝对路径(用于校验「就绪」与系统对比)。 */
export function runtimeExecutableIn(type: RuntimeType, root: string): string {
	if (process.platform === "win32") return join(root, type === "python" ? "python.exe" : "node.exe");
	return join(root, "bin", type === "python" ? "python3" : "node");
}

export function executablePathFor(type: RuntimeType, version: string = runtimeVersion(type)): string {
	return runtimeExecutableIn(type, installDir(type, version));
}

/** npm 全局安装前缀(私有目录,与运行时版本解耦、不污染系统)。 */
export function npmGlobalPrefixDir(): string {
	return join(runtimesDir(), ".npm-global");
}
/** 当前平台的托管 Git 条目；只有 Windows 提供，其余平台返回 undefined。 */
export function gitPlatformEntry(): GitPlatformEntry | undefined {
	return RUNTIME_MANIFEST.git.platforms[currentPlatformTag()];
}

/** 托管 Git 安装目录：~/.tengen/runtimes/git/<version>/ */
export function gitInstallDir(version: string = RUNTIME_MANIFEST.git.version): string {
	return join(runtimesDir(), "git", version);
}

/** MinGit 的 `cmd` 目录只放 git 入口，不会把 mingw64 下的 GNU 工具暴露到 PATH。 */
export function gitBinDir(version: string = RUNTIME_MANIFEST.git.version): string {
	return join(gitInstallDir(version), "cmd");
}

export function gitExecutablePath(version: string = RUNTIME_MANIFEST.git.version): string {
	return join(gitBinDir(version), "git.exe");
}
