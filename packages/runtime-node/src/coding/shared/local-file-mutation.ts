import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { access, link, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import { isPathInsideRoot } from "../../sandbox/sandbox-permissions.js";
import type { EditOperations } from "../tools/edit/edit-contracts.js";
import type { NodeFileReadSession, NodePreparedRead } from "../tools/read/file-read-session.js";
import { fileReadCapacity } from "../tools/read/read-capacity.js";
import { bindWorkspace, readVerifiedFile, sameRevision } from "../tools/read/read-local-file.js";
import type { WriteOperations, WritePathPolicy } from "../tools/write/write-tool.js";
import { resolveWritablePath } from "./path-resolution.js";

type Request = { sessionId: string; signal: AbortSignal };
type Operations = EditOperations & WriteOperations;
const pending = new Set<string>();

function conflict(): never {
	throw new RuntimeToolExecutionError("File changed before commit. Read the current file and retry.", {
		code: "file_revision_conflict",
		retryable: false,
	});
}

async function entry(path: string) {
	try {
		return await lstat(path, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

// 不存在的文件也必须授权到具体叶子，而非最近存在的父目录。悬空链接不能当作不存在。
async function capture(path: string) {
	let ancestor = path;
	while (!(await entry(ancestor))) {
		const parent = dirname(ancestor);
		if (parent === ancestor) conflict();
		ancestor = parent;
	}
	const canonical = await realpath(ancestor);
	const target = resolve(canonical, relative(ancestor, path));
	const identity = ancestor === path ? await entry(target) : undefined;
	if (ancestor === path && (!identity?.isFile() || !identity.ino || identity.nlink !== 1n)) conflict();
	const verifyParent = bindWorkspace(identity ? dirname(target) : ancestor);
	if (!verifyParent) conflict();
	return { path, target, identity, verifyParent };
}

type Target = Awaited<ReturnType<typeof capture>>;

async function verify(snapshot: Target) {
	let current: Target;
	try {
		await snapshot.verifyParent();
		current = await capture(snapshot.path);
	} catch (error) {
		if (
			error instanceof RuntimeToolExecutionError ||
			["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")
		)
			conflict();
		throw error;
	}
	if (current.target !== snapshot.target) conflict();
	if (snapshot.identity ? !current.identity || !sameRevision(snapshot.identity, current.identity) : current.identity)
		conflict();
}

async function readOriginal(
	snapshot: Target,
	signal: AbortSignal,
	check: () => Promise<void>,
	consume: (chunk: Buffer) => void,
) {
	if (!snapshot.identity) conflict();
	try {
		await readVerifiedFile(snapshot.target, signal, check, consume, {
			identity: snapshot.identity,
			access: { targetPath: snapshot.target, targetBoundary: snapshot.target },
		});
	} catch (error) {
		signal.throwIfAborted();
		if (
			(error instanceof RuntimeToolExecutionError && error.details.code === "read_permission_denied") ||
			["ENOENT", "ENOTDIR", "EISDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")
		)
			conflict();
		throw error;
	}
}

async function original(snapshot: Target, signal: AbortSignal, check: () => Promise<void>) {
	const chunks: Buffer[] = [];
	await readOriginal(snapshot, signal, check, (chunk) => chunks.push(chunk));
	await verify(snapshot);
	return Buffer.concat(chunks);
}

// 排斥本进程内同目标提交；对非协作外部写者只承诺发布前复核，不声称文件系统 CAS。
async function publish(
	snapshot: Target,
	content: string | Uint8Array,
	before: Uint8Array | null,
	signal: AbortSignal,
	check: () => Promise<void>,
) {
	const { target, identity } = snapshot;
	const key = process.platform === "win32" ? target.toLowerCase() : target;
	if (pending.has(key)) conflict();
	pending.add(key);
	const temporary = join(dirname(target), `.tengen-${randomUUID()}.tmp`);
	let staged: BigIntStats | undefined;
	let published = false;
	try {
		await verify(snapshot);
		await check();
		if (identity) await access(target, constants.W_OK);
		else {
			// 建目录是写入副作用，须与发布共用已准入的许可，不能在排队之前执行。
			await mkdir(dirname(target), { recursive: true });
			await verify(snapshot);
		}
		await check();
		const handle = await open(temporary, "wx", identity ? 0o600 : 0o666);
		try {
			staged = await handle.stat({ bigint: true });
			await handle.writeFile(content, { signal });
			if (identity && process.platform !== "win32") await handle.chmod(Number(identity.mode & 0o777n));
			staged = await handle.stat({ bigint: true });
		} finally {
			await handle.close();
		}
		if (before !== null) {
			let offset = 0;
			await readOriginal(snapshot, signal, check, (chunk) => {
				if (!chunk.equals(before.subarray(offset, offset + chunk.length))) conflict();
				offset += chunk.length;
			});
			if (offset !== before.length) conflict();
		}
		await check();
		await verify(snapshot);
		const latest = await entry(temporary);
		if (!latest || !sameRevision(staged, latest) || latest.nlink !== 1n) conflict();
		signal.throwIfAborted();
		if (before === null) {
			try {
				await link(temporary, target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") conflict();
				throw error;
			}
		} else {
			await rename(temporary, target);
			staged = undefined;
		}
		published = true;
		return latest;
	} finally {
		pending.delete(key);
		if (staged) {
			try {
				const current = await entry(temporary);
				if (current && current.dev === staged.dev && current.ino === staged.ino)
					await rm(temporary, { force: true });
			} catch (error) {
				// 独占发布成功后，清理故障不能把已提交变更伪装为可重试的写入失败。
				console.warn("[file-mutation] temporary cleanup failed", {
					published,
					code: (error as NodeJS.ErrnoException).code,
				});
			}
		}
	}
}

export const runProviderFileIO = fileReadCapacity.session();

/** 已经由上层 Capability 授权的本机写入。使用精确路径，不套用模型的文件名纠错。 */
export async function writeManagedLocalFile(options: {
	path: string;
	content: string;
	encoding?: "utf8" | "base64";
	signal: AbortSignal;
	authorize: (canonicalPath: string) => Promise<void>;
}) {
	const { path, content, encoding, signal, authorize } = options;
	if (!isAbsolute(path)) conflict();
	const snapshot = await runProviderFileIO(signal, () => capture(resolve(path)));
	const check = async () => {
		signal.throwIfAborted();
		await authorize(snapshot.target);
		signal.throwIfAborted();
	};
	await check();
	await runProviderFileIO(signal, async () => {
		await verify(snapshot);
		const before = snapshot.identity ? await original(snapshot, signal, check) : null;
		await publish(snapshot, encoding === "base64" ? Buffer.from(content, encoding) : content, before, signal, check);
	});
}

interface PreparedWrite extends NodePreparedRead {
	readonly committed: boolean;
	matchesGrant(grant: object): boolean;
	bindGrant(grant: object): void;
}

export function createLocalMutationHost(cwd: string, session?: NodeFileReadSession, sandbox = false) {
	// 只给现有授权对象附加本宿主发布的文件身份。撤权或重建宿主后不继承旧身份。
	const publishedFiles = new WeakMap<object, BigIntStats>();
	const workspace = sandbox ? bindWorkspace(cwd) : undefined;
	const permits = new AsyncLocalStorage<{
		snapshot: Target;
		check: () => Promise<void>;
		used: boolean;
		markCommitted(file: BigIntStats): void;
	}>();
	const run = session?.runFileIO ?? fileReadCapacity.session();
	function bindOperations(request: Request, policy?: WritePathPolicy): Operations {
		const permit = permits.getStore();
		if (sandbox && (!permit || permit.used)) conflict();
		if (permit) permit.used = true;
		const signal = session ? AbortSignal.any([session.fullAccess.readSignal, request.signal]) : request.signal;
		const check = async () => {
			await permit?.check();
			session?.assertSubject(request.sessionId);
			signal.throwIfAborted();
		};
		let snapshot = permit?.snapshot;
		async function bind(path: string) {
			await check();
			snapshot ??= await capture(resolve(path));
			if (snapshot.path !== resolve(path)) conflict();
			const reason = policy?.getRejectionReason(snapshot.target);
			if (reason !== undefined) throw new Error(reason);
			await verify(snapshot);
			await check();
			return snapshot;
		}
		return {
			async access(path) {
				const target = await bind(path);
				await access(target.target, constants.R_OK | constants.W_OK);
			},
			readFile: (path) => run(signal, async () => original(await bind(path), signal, check)),
			tryReadFile: (path) =>
				run(signal, async () => {
					const target = await bind(path);
					return target.identity ? original(target, signal, check) : null;
				}),
			async mkdir(directory) {
				if (!snapshot || dirname(snapshot.path) !== resolve(directory)) conflict();
				// 实际建目录延迟到受管发布，避免取消或排队失败时留下目录。
				await check();
			},
			async writeFile(path, content, before) {
				if (before === undefined || !snapshot || !!snapshot.identity !== (before !== null)) conflict();
				const commit = async (active: AbortSignal) => {
					const file = await publish(await bind(path), content, before, active, check);
					permit?.markCommitted(file);
				};
				if (session)
					await session.runWrite({ path: snapshot.target, content, sessionId: request.sessionId, signal }, commit);
				else await run(signal, () => commit(signal));
			},
		};
	}
	async function prepareWrite(
		requestedPath: string,
		workspaceCwd: string,
		sessionId: string,
		signal: AbortSignal,
	): Promise<PreparedWrite> {
		if (!workspace || !requestedPath || resolve(workspaceCwd) !== resolve(cwd)) conflict();
		session?.assertSubject(sessionId);
		const root = await workspace();
		const snapshot = await run(signal, () => capture(resolve(resolveWritablePath(requestedPath, cwd))));
		let used = false;
		let committed: BigIntStats | undefined;
		return {
			matchesGrant(grant) {
				const file = publishedFiles.get(grant);
				const current = snapshot.identity;
				// link/rename 会更新 ctime；确认仍是同一个已发布对象，单次修改另行检查完整修订。
				return (
					!!file &&
					!!current &&
					file.dev === current.dev &&
					file.ino === current.ino &&
					file.birthtimeNs === current.birthtimeNs
				);
			},
			bindGrant(grant) {
				if (committed) publishedFiles.set(grant, committed);
			},
			get committed() {
				return committed !== undefined;
			},
			access: Object.freeze({
				workspaceRoot: root,
				targetPath: snapshot.path,
				targetBoundary: snapshot.target,
				allowed: isPathInsideRoot(snapshot.target, root),
			}),
			async run(execute, revalidate) {
				if (used) conflict();
				used = true;
				let active = true;
				const check = async () => {
					if (!active || (await workspace()) !== root || (revalidate && !(await revalidate()))) conflict();
					session?.assertSubject(sessionId);
					signal.throwIfAborted();
				};
				await check();
				await verify(snapshot);
				try {
					return await permits.run(
						{
							snapshot,
							check,
							used: false,
							markCommitted(file) {
								committed = file;
							},
						},
						execute,
					);
				} finally {
					// 异步子任务会继承 AsyncLocalStorage，回调退出时一并收回许可。
					active = false;
				}
			},
		};
	}
	return { bindOperations, prepareWrite };
}
