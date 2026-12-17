import { type BigIntStats, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import { isPathInsideRoot } from "../../../sandbox/sandbox-permissions.js";
import {
	type NodeWorkspacePathAccess,
	resolveNodeWorkspacePathAccess,
} from "../../../sandbox/workspace-path-access.js";

export function readDenied(): RuntimeToolExecutionError {
	return new RuntimeToolExecutionError("Permission denied: file read is not authorized", {
		code: "read_permission_denied",
		retryable: false,
	});
}

// 工厂是同步边界，必须在交还会话前绑定目录，而不是由首次工具调用选择根。
export function bindWorkspace(cwd: string) {
	let root: string;
	let identity: BigIntStats;
	try {
		root = realpathSync.native(cwd);
		identity = statSync(root, { bigint: true });
	} catch {
		// 兼容离线装配；无法核实根目录时，不签发沙箱许可。
		return undefined;
	}
	if (!identity.isDirectory() || !identity.ino) return undefined;
	return async () => {
		if ((await realpath(cwd)) !== root) throw readDenied();
		const current = await lstat(root, { bigint: true });
		if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) throw readDenied();
		return root;
	};
}

// 宿主资料可能在会话开始后才创建。只允许在原有祖先下按原名称创建，不能跟随新增链接。
export function bindLocalReadRoot(path: string) {
	let ancestor = path;
	try {
		while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
			const parent = dirname(ancestor);
			if (parent === ancestor) return undefined;
			ancestor = parent;
		}
	} catch {
		return undefined; // 不可访问不是不存在，不得改用更高层目录授权。
	}
	const anchor = bindWorkspace(ancestor);
	if (ancestor === path || !anchor) return anchor;
	let verify: ReturnType<typeof bindWorkspace>;
	return async () => {
		const expected = resolve(await anchor(), relative(ancestor, path));
		verify ??= bindWorkspace(path);
		if (!verify || (await verify()) !== expected) throw readDenied();
		return expected;
	};
}

export interface FileSnapshot {
	readonly access: NodeWorkspacePathAccess;
	readonly identity: BigIntStats;
}

export async function captureReadTarget(path: string, cwd: string): Promise<FileSnapshot> {
	const access = await resolveNodeWorkspacePathAccess(path, cwd);
	// 不存在的路径，工作区算法会返回最近存在的祖先；不能将该目录当成文件许可。
	const canonical = await realpath(access.targetPath).catch((error: unknown) => {
		if (access.allowed) throw error;
		throw new RuntimeToolExecutionError(
			'Access denied by sandbox: target is outside workspace root for tool "read"',
			{
				code: "read_permission_denied",
				retryable: false,
			},
		);
	});
	if (canonical !== access.targetBoundary || (await realpath(cwd)) !== access.workspaceRoot) throw readDenied();
	const identity = await lstat(canonical, { bigint: true });
	return { access: Object.freeze(access), identity };
}

export function sameRevision(expected: BigIntStats, actual: BigIntStats): boolean {
	return (
		actual.isFile() &&
		actual.ino !== 0n &&
		actual.dev === expected.dev &&
		actual.ino === expected.ino &&
		actual.size === expected.size &&
		actual.ctimeNs === expected.ctimeNs &&
		actual.mtimeNs === expected.mtimeNs
	);
}

interface LocalReadRoot {
	readonly path: string;
	readonly verify: ReturnType<typeof bindWorkspace>;
}

/** SSH 的本地例外须同时命中同一个宿主根的词法和规范路径，不能用软链接跨根。 */
async function withinLocalRoots(path: string, canonical: string, roots: readonly LocalReadRoot[]): Promise<boolean> {
	for (const root of roots) {
		if (!root.verify || !isPathInsideRoot(path, root.path)) continue;
		if (isPathInsideRoot(canonical, await root.verify())) return true;
	}
	return false;
}

export async function readVerifiedFile(
	path: string,
	signal: AbortSignal,
	check: () => Promise<void>,
	consume: (chunk: Buffer) => void,
	snapshot?: {
		readonly identity: BigIntStats;
		readonly access: Pick<NodeWorkspacePathAccess, "targetBoundary" | "targetPath">;
	},
	roots?: readonly LocalReadRoot[],
): Promise<void> {
	await check();
	if (roots && !roots.some((root) => root.verify && isPathInsideRoot(path, root.path))) throw readDenied();
	const canonical = await realpath(path);
	if (snapshot && (canonical !== snapshot.access.targetBoundary || resolve(path) !== snapshot.access.targetPath))
		throw readDenied();
	if (roots && !(await withinLocalRoots(path, canonical, roots))) throw readDenied();
	const before = await lstat(canonical, { bigint: true });
	if (before.isDirectory()) throw Object.assign(new Error("Directory"), { code: "EISDIR" });
	if (snapshot && !sameRevision(snapshot.identity, before)) throw readDenied();
	if (!before.isFile() || !before.ino || ((snapshot || roots) && before.nlink !== 1n)) throw readDenied();
	await check();
	const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		// 在打开后及交付前检查同一描述符，捕获审批/排队期间的替换和中途改写。
		async function verify() {
			await check();
			if (roots && !(await withinLocalRoots(path, canonical, roots))) throw readDenied();
			if (
				(await realpath(path)) !== canonical ||
				!sameRevision(before, await file.stat({ bigint: true })) ||
				!sameRevision(before, await lstat(canonical, { bigint: true }))
			)
				throw readDenied();
			signal.throwIfAborted();
		}
		await verify();
		const stream = file.createReadStream({ autoClose: false, signal, highWaterMark: 256 * 1024 });
		for await (const chunk of stream) {
			signal.throwIfAborted();
			consume(chunk);
		}
		await verify();
	} finally {
		await file.close();
	}
}
