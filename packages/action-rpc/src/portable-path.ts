import { isAbsolute, join, relative, resolve, win32 } from "node:path";
import { getTengenHomePath } from "./endpoint-file.js";

/**
 * 持久化便携路径前缀令牌。
 * 位于 TENGEN_HOME 内部的路径落盘时编码为 `$TENGEN_HOME/<posix/rel>`，
 * 外部用户目录（如 `D:\Projects\app`）与远端 URI（`ssh://...`）保持原样。
 */
export const TENGEN_HOME_TOKEN = "$TENGEN_HOME";

const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;

function isWindowsPath(value: string): boolean {
	return WINDOWS_DRIVE_PATTERN.test(value) || value.startsWith("\\\\");
}

function normalizeForComparison(value: string, useWin32: boolean): string {
	const resolved = useWin32 ? win32.resolve(value) : resolve(value);
	return useWin32 ? resolved.toLowerCase() : resolved;
}

export function isPortableTengenPath(value: string): boolean {
	return (
		value === TENGEN_HOME_TOKEN ||
		value.startsWith(`${TENGEN_HOME_TOKEN}/`) ||
		value.startsWith(`${TENGEN_HOME_TOKEN}\\`)
	);
}

/**
 * 将绝对路径编码为便携路径：
 * - 位于 `home` 内部 → `$TENGEN_HOME` 或 `$TENGEN_HOME/<posix-rel>`
 * - 已是便携路径 / 外部路径 / 远端 URI / 空字符串 → 原样返回
 */
export function toPortableTengenPath(inputPath: string, home: string = getTengenHomePath()): string {
	if (!inputPath || isPortableTengenPath(inputPath) || URI_SCHEME_PATTERN.test(inputPath)) {
		return inputPath;
	}
	const useWin32 = process.platform === "win32" || isWindowsPath(home) || isWindowsPath(inputPath);
	const absoluteInput = useWin32 ? win32.isAbsolute(inputPath) : isAbsolute(inputPath);
	if (!absoluteInput) return inputPath;

	const resolvedHome = useWin32 ? win32.resolve(home) : resolve(home);
	const resolvedInput = useWin32 ? win32.resolve(inputPath) : resolve(inputPath);

	const compareHome = normalizeForComparison(resolvedHome, useWin32);
	const compareInput = normalizeForComparison(resolvedInput, useWin32);
	if (compareInput === compareHome) return TENGEN_HOME_TOKEN;

	const rel = useWin32 ? win32.relative(compareHome, compareInput) : relative(compareHome, compareInput);
	if (
		!rel ||
		rel === ".." ||
		rel.startsWith("..\\") ||
		rel.startsWith("../") ||
		(useWin32 ? win32.isAbsolute(rel) : isAbsolute(rel))
	) {
		return inputPath;
	}

	// 保留原始大小写：从 resolvedHome 与 resolvedInput 计算实际相对路径。
	const originalRel = useWin32 ? win32.relative(resolvedHome, resolvedInput) : relative(resolvedHome, resolvedInput);
	const posixRel = originalRel.replaceAll("\\", "/");
	return `${TENGEN_HOME_TOKEN}/${posixRel}`;
}

/**
 * 将便携路径还原为当前平台本地绝对路径；
 * 非便携路径（包括历史存量绝对路径与 `ssh://` URI）原样返回以保证向后兼容。
 */
export function fromPortableTengenPath(storedPath: string, home: string = getTengenHomePath()): string {
	if (!storedPath || !isPortableTengenPath(storedPath)) return storedPath;
	const useWin32 = process.platform === "win32" || isWindowsPath(home);
	const resolvedHome = useWin32 ? win32.resolve(home) : resolve(home);
	if (storedPath === TENGEN_HOME_TOKEN) return resolvedHome;

	const suffix = storedPath.slice(TENGEN_HOME_TOKEN.length + 1).replaceAll("\\", "/");
	const segments = suffix.split("/").filter((segment) => segment.length > 0 && segment !== ".");
	if (segments.some((segment) => segment === "..")) {
		// 拒绝通过 `..` 逃逸出 TENGEN_HOME。
		return storedPath;
	}
	return segments.length === 0
		? resolvedHome
		: useWin32
			? win32.join(resolvedHome, ...segments)
			: join(resolvedHome, ...segments);
}

/** 迁移器专用：把命中旧 home 前缀的历史绝对路径升级为 `$TENGEN_HOME/...`。 */
export function rewriteLegacyHomePathToPortable(storedPath: string, oldHome: string): string {
	if (!storedPath || isPortableTengenPath(storedPath)) return storedPath;
	return toPortableTengenPath(storedPath, oldHome);
}
