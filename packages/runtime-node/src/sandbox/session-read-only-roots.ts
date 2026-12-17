import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isPathInsideRoot } from "./sandbox-permissions.js";

// 续接只会改变会话分桶，不会更换宿主数据目录。只对装配时识别出的宿主开放例外。
export function bindSessionReadOnlyRoots(readRoots: () => readonly string[] | undefined) {
	const anchors = new Map<string, () => boolean>();
	for (const root of readRoots() ?? []) {
		const base = dirname(dirname(root));
		if (!isAbsolute(root) || anchors.has(base)) continue;
		try {
			const canonical = realpathSync(base);
			const initial = statSync(canonical, { bigint: true });
			if (!initial.isDirectory() || !initial.ino) continue;
			anchors.set(base, () => {
				if (realpathSync(base) !== canonical) return false;
				const current = statSync(canonical, { bigint: true });
				return initial.dev === current.dev && initial.ino === current.ino;
			});
		} catch {
			// 不可验证的宿主不签发只读例外。
		}
	}
	return () =>
		(readRoots() ?? []).filter((root) => {
			try {
				return anchors.get(dirname(dirname(root)))?.() === true;
			} catch {
				return false; // 目录消失或不可访问，撤销本次放行。
			}
		});
}

// 允许自定义 agentDir 本身有规范路径别名（如 macOS 的 /var），但下两级是宿主管理的
// 产物类别和会话标识，不能沿其中任何一级的链接把另一个会话变成只读例外。
function artifactRoot(root: string): string | undefined {
	if (!isAbsolute(root)) return undefined;
	const category = dirname(root);
	try {
		const base = realpathSync(dirname(category));
		const expected = join(base, basename(category), basename(root));
		if (existsSync(root)) {
			const actual = realpathSync(root);
			return relative(expected, actual) === "" ? actual : undefined;
		}
		// 续接后的目录可能尚未创建。只允许预期位置，绝不将祖先本身当成授权根。
		if (existsSync(category) && relative(dirname(expected), realpathSync(category)) !== "") return undefined;
		return expected;
	} catch {
		// 不能核实目录归属时不提供例外，仍走通常的沙箱检查。
		return undefined;
	}
}

export function isInsideSessionReadOnlyRoots(targetPath: string, roots: readonly string[]): boolean {
	return roots.some((root) => {
		const canonical = artifactRoot(root);
		return canonical !== undefined && (isPathInsideRoot(targetPath, root) || isPathInsideRoot(targetPath, canonical));
	});
}

/** OS 沙箱只能挂载已存在且归属可验证的产物目录。 */
export function existingSessionReadOnlyRoots(roots: readonly string[] | undefined): string[] {
	const result = new Set<string>();
	for (const root of roots ?? []) {
		const canonical = artifactRoot(root);
		if (canonical && existsSync(canonical)) result.add(canonical);
	}
	return [...result];
}
