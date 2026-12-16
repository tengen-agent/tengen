import { existsSync, realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { isPathInsideRoot } from "./sandbox-permissions.js";

/**
 * 当前会话自己的产物目录（工具完整结果、后台任务日志）在沙箱里只读放行。
 *
 * 这些目录位于敏感的 Tengen 数据目录之下，默认被沙箱整体拒绝；但里面的内容都是本会话已经产生、
 * 并在工具结果里把路径交给了模型的输出。放行只覆盖调用方给出的会话子目录，且只用于读取。
 *
 * 根目录在检查时才取 realpath（目录可能在会话开始后才创建）。目标路径可能是请求里的原始路径，
 * 也可能是已解析软链接的真实路径，所以同时与根目录的原始位置和真实位置比较；调用方负责要求
 * 两者都落在根目录内，避免软链接把读取引到外面。
 */
export function isInsideSessionReadOnlyRoots(targetPath: string, roots: readonly string[]): boolean {
	return roots.some(
		(root) =>
			isPathInsideRoot(targetPath, resolvePath(root)) || isPathInsideRoot(targetPath, realpathOrResolved(root)),
	);
}

/** 已存在的只读根目录的真实路径；OS 沙箱只能挂载或放行已存在的目录。 */
export function existingSessionReadOnlyRoots(roots: readonly string[] | undefined): string[] {
	return Array.from(new Set((roots ?? []).filter((root) => existsSync(root)).map(realpathOrResolved)));
}

function realpathOrResolved(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolvePath(path);
	}
}
