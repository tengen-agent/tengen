import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveNodeWorkspacePathAccess } from "../../../sandbox/workspace-path-access.js";
import { formatNotFoundPath, resolveExistingPath } from "../../shared/path-resolution.js";
import type { NodePreparedRead } from "../read/file-read-session.js";
import { bindWorkspace, readDenied } from "../read/read-local-file.js";

interface Scan {
	readonly path: string;
	readonly cwd: string;
	readonly requestedPath: string;
	check(): Promise<void>;
	used: boolean;
}

// 目录工具来自共享目录，授权属于调用它的会话。不能把本次目标写到共享工具对象上。
const scans = new AsyncLocalStorage<Scan>();

export function takeTreeScan(cwd: string, path: string): Scan | undefined {
	const scan = scans.getStore();
	if (!scan) return undefined;
	if (scan.used || resolve(cwd) !== scan.cwd || path !== scan.requestedPath) throw readDenied();
	scan.used = true;
	return scan;
}

export function createTreePreparation(cwd: string) {
	const workspace = bindWorkspace(cwd);
	return async (requestedPath: string, workspaceCwd: string, signal: AbortSignal): Promise<NodePreparedRead> => {
		signal.throwIfAborted();
		if (!workspace || resolve(cwd) !== resolve(workspaceCwd)) throw readDenied();
		const root = await workspace();
		const path = resolveExistingPath(requestedPath, cwd);
		const access = Object.freeze(await resolveNodeWorkspacePathAccess(path, cwd));
		if (access.workspaceRoot !== root) throw readDenied();
		const missing = !existsSync(access.targetPath);
		const directory = missing ? undefined : bindWorkspace(access.targetPath);
		const entry = directory ? await lstat(access.targetPath, { bigint: true }) : undefined;
		signal.throwIfAborted();
		let used = false;
		return {
			access,
			async run(execute, revalidate) {
				if (used) throw readDenied();
				used = true;
				if (!directory || !entry) {
					// 不存在时不能把最近存在的祖先当作该目录授权，更不能接受审批后补建的目标。
					if (!missing) throw new Error(`Not a directory: ${access.targetPath}`);
					if (!access.allowed || (await workspace()) !== root) throw readDenied();
					const parent = await resolveNodeWorkspacePathAccess(dirname(access.targetPath), cwd);
					if (!parent.allowed || parent.targetBoundary !== access.targetBoundary) throw readDenied();
					throw new Error(formatNotFoundPath(access.targetPath, cwd));
				}
				let active = true;
				const check = async () => {
					signal.throwIfAborted();
					if (!active || (revalidate && !(await revalidate()))) throw readDenied();
					if ((await workspace()) !== root || (await directory()) !== access.targetBoundary) throw readDenied();
					const current = await lstat(access.targetPath, { bigint: true });
					if (entry.dev !== current.dev || entry.ino !== current.ino) throw readDenied();
					signal.throwIfAborted();
				};
				try {
					await check();
					return await scans.run(
						{ cwd: resolve(cwd), path: access.targetBoundary, requestedPath, check, used: false },
						execute,
					);
				} finally {
					active = false;
				}
			},
		};
	};
}
