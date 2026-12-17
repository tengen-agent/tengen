import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { isAbsolute, relative, resolve } from "node:path";
import {
	bindCapability,
	type CapabilityAccessAuditEvent,
	CapabilityAccessController,
	CapabilityHub,
} from "@tengen/capability-runtime";
import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import { CAPABILITY_ERROR_CODES, CapabilityError } from "@tengen-agent/capability-sdk";
import { FOUNDATION_FILESYSTEM_CAPABILITIES } from "@tengen-agent/capability-sdk/foundation";
import { isPathInsideRoot } from "../../../sandbox/sandbox-permissions.js";
import type { NodeWorkspacePathAccess } from "../../../sandbox/workspace-path-access.js";
import { resolveReadPath } from "../../shared/path-resolution.js";
import { fileReadCapacity } from "./read-capacity.js";
import {
	bindLocalReadRoot,
	bindWorkspace,
	captureReadTarget,
	type FileSnapshot,
	readDenied,
	readVerifiedFile,
} from "./read-local-file.js";
import { classifyReadError, type ReadSourceRequest, type ReadToolOptions } from "./read-tool.js";

import { ReadWindow, type TextRange, type TextWindow } from "./read-window.js";

const binary = FOUNDATION_FILESYSTEM_CAPABILITIES.READ_BINARY_FILE;
const write = FOUNDATION_FILESYSTEM_CAPABILITIES.WRITE_FILE;
const writeAudit = channel("tengen.runtime-node.file-write");
const audit = channel("tengen.runtime-node.file-read");
const boundPath = "session-file-target";
type Revalidate = () => boolean | Promise<boolean>;
type Source = Required<Pick<ReadToolOptions, "readSource" | "resolveSourcePath" | "readSignal" | "processRead">>;

export interface NodePreparedRead {
	readonly access: NodeWorkspacePathAccess;
	run<T>(execute: () => Promise<T>, revalidate?: Revalidate): Promise<T>;
}

interface WriteRequest {
	readonly path: string;
	readonly content: string;
	readonly sessionId: string;
	readonly signal: AbortSignal;
}

export interface NodeFileReadSession {
	/** 仅供受信文件适配器在取得原修订后调用；提交不能再次申请同一 I/O 配额。 */
	runWrite(request: WriteRequest, commit: (signal: AbortSignal) => Promise<void>): Promise<void>;
	readonly fullAccess: Source;
	readonly runFileIO: ReturnType<typeof fileReadCapacity.session>;
	readRemote(path: string, request: ReadSourceRequest): Promise<Buffer | TextWindow>;
	/** 修改前的完整原字节不是 read 的模型输出，不应用行窗口或媒体预算。 */
	readRemoteRevision(path: string, request: ReadSourceRequest): Promise<Buffer>;
	assertSubject(sessionId: string): void;
	readonly sandbox: Source;
	prepareRead(
		requestedPath: string,
		workspaceCwd: string,
		sessionId: string,
		signal: AbortSignal,
	): Promise<NodePreparedRead>;
	readLocal(absolutePath: string, request: ReadSourceRequest): Promise<Buffer | TextWindow>;
	dispose(): void;
}

interface Permit {
	readonly requestedPath: string;
	readonly snapshot: FileSnapshot;
	readonly sessionId: string;
	readonly signal: AbortSignal;
	readonly revalidate?: Revalidate;
	used: boolean;
}

// 仅复核已作出的授权，不弹窗。撤销无需等待外部状态查询，失败不向模型转发审批异常。
async function validGrant(revalidate: Revalidate, signal: AbortSignal) {
	if (signal.aborted) return false;
	let abort!: () => void;
	const aborted = new Promise<false>((resolve) => {
		abort = () => resolve(false);
	});
	signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([revalidate(), aborted]);
	} catch {
		return false;
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

interface Operation {
	readonly path: string;
	readonly sessionId: string;
	readonly permit?: Permit;
	readonly remote?: boolean;
	readonly revision?: boolean;
	readonly range?: TextRange;
	window?: Omit<TextWindow, "bytes">;
	readonly localSnapshot?: FileSnapshot;
	readonly localDecision?: "allow" | "confirm";
	reason?: CapabilityAccessAuditEvent["reason"];
}

/** 提交身份来自宿主装配。请求的 sessionId 只做一致性检查，不能从工具入参取得新的授权。 */
export function createNodeFileReadSession(options: {
	sessionId: string;
	cwd: string;
	readSessionId?: () => string;
	remoteRead?: (path: string, signal: AbortSignal, consume: (chunk: Uint8Array) => void) => Promise<void>;
	localReadRoots?: readonly string[];
	localReadPolicy?: (path: string, sessionId: string) => "allow" | "deny" | "confirm";
	confirmLocalRead?: (path: string, signal: AbortSignal) => Promise<boolean>;
}): NodeFileReadSession {
	const { sessionId, cwd, readSessionId, remoteRead } = options;
	const remote = !!remoteRead || /^ssh:\/\//i.test(cwd);
	const workspace = remote ? undefined : bindWorkspace(cwd);
	const localRoots =
		remote || options.localReadRoots
			? (options.localReadRoots ?? []).filter(isAbsolute).map((path) => ({ path, verify: bindLocalReadRoot(path) }))
			: undefined;
	const current = () => (readSessionId ? readSessionId() : sessionId);
	const lifetime = new AbortController();
	const run = fileReadCapacity.session();
	const grants = new AsyncLocalStorage<Permit>();
	const invocations = new AsyncLocalStorage<
		Operation & {
			readonly mutation?: { content: string; commit: (signal: AbortSignal) => Promise<void> };
		}
	>();
	const hub = new CapabilityHub();
	const owner = randomUUID();
	function record(decision: "allow" | "deny", reason: string, durationMs: number) {
		audit.publish({ subject: owner, capabilityId: binary.id, decision, reason, durationMs });
	}
	function deny(reason: string): never {
		record("deny", reason, 0);
		throw readDenied();
	}
	function assertSubject(id: string) {
		if (!id || id !== current() || lifetime.signal.aborted) {
			deny(lifetime.signal.aborted ? "session-revoked" : "subject-mismatch");
		}
	}
	async function checkPermit(permit: Permit, signal: AbortSignal) {
		if ((await workspace?.()) !== permit.snapshot.access.workspaceRoot) throw readDenied();
		if (permit.revalidate && !(await validGrant(permit.revalidate, signal))) throw readDenied();
	}
	const registration = hub.foundation.registerOwner(owner, [
		bindCapability(write, {
			async execute({ path, content }, { signal }) {
				const operation = invocations.getStore();
				const mutation = operation?.mutation;
				if (!operation || !mutation || operation.path !== path || mutation.content !== content) throw writeDenied();
				await run(signal, async () => {
					if (operation.sessionId !== current() || lifetime.signal.aborted) throw writeDenied();
					signal.throwIfAborted();
					await mutation.commit(signal);
				});
				return undefined;
			},
		}),
		bindCapability(binary, {
			async execute({ path }, { signal }) {
				const invocation = invocations.getStore();
				if (!invocation || invocation.path !== path) throw readDenied();
				const { permit } = invocation;
				const bytes = await run(signal, async () => {
					const check = async () => {
						if (permit) await checkPermit(permit, signal);
						if (current() !== invocation.sessionId || signal.aborted) throw readDenied();
						if (
							invocation.localDecision &&
							options.localReadPolicy?.(path, invocation.sessionId) !== invocation.localDecision
						)
							throw readDenied();
					};
					const reader = new ReadWindow(invocation.range);
					if (invocation.remote) {
						if (!remoteRead) throw readDenied();
						await check();
						if (invocation.revision) {
							const chunks: Uint8Array[] = [];
							await remoteRead(path, signal, (chunk) => chunks.push(chunk));
							await check();
							return Buffer.concat(chunks);
						}
						await remoteRead(path, signal, reader.push);
					} else {
						await readVerifiedFile(
							path,
							signal,
							check,
							reader.push,
							permit?.snapshot ?? invocation.localSnapshot,
							localRoots,
						);
					}
					const result = await reader.finish();
					if (Buffer.isBuffer(result)) return result;
					const { bytes, ...window } = result;
					invocation.window = window;
					return bytes;
				});
				return { data: bytes.toString("base64"), mimeType: "application/octet-stream", size: bytes.length };
			},
		}),
	]);
	const controller = new CapabilityAccessController(hub, {
		audit(event) {
			const invocation = invocations.getStore();
			if (invocation) invocation.reason = event.reason;
		},
		constraintEvaluators: [
			{
				kind: boundPath,
				evaluate({ capabilityId, constraint, input }) {
					const operation = invocations.getStore();
					return (
						capabilityId === (operation?.mutation ? write.id : binary.id) &&
						constraint.value === owner &&
						operation !== undefined &&
						operation.sessionId === current() &&
						typeof input === "object" &&
						input !== null &&
						"path" in input &&
						input.path === operation.path &&
						(!operation.mutation || ("content" in input && input.content === operation.mutation.content))
					);
				},
			},
		],
	});
	const authorize = (id: string) =>
		controller.createSession({
			subject: { id: owner, sessionId: id },
			grants: [binary.id, write.id].map((capabilityId) => ({
				capabilityId,
				constraints: [{ kind: boundPath, value: owner }],
			})),
		});
	let access = authorize(sessionId);
	function accessFor(id: string) {
		if (access.subject.sessionId !== id) {
			access.revoke();
			access = authorize(id);
		}
		return access.client;
	}

	function writeDenied() {
		return new RuntimeToolExecutionError("Permission denied: file write is not authorized", {
			code: "write_permission_denied",
			retryable: false,
		});
	}

	async function runWrite(
		{ path, content, sessionId: id, signal }: WriteRequest,
		commit: (signal: AbortSignal) => Promise<void>,
	) {
		const start = performance.now();
		const report = (decision: "allow" | "deny", reason: string) =>
			writeAudit.publish({
				subject: owner,
				capabilityId: write.id,
				decision,
				reason,
				durationMs: performance.now() - start,
			});
		try {
			if (!id || id !== current() || lifetime.signal.aborted) throw writeDenied();
			const client = accessFor(id);
			await invocations.run({ path, sessionId: id, mutation: { content, commit } }, () =>
				client.invoke(write, { path, content }, { signal }),
			);
		} catch (error) {
			const cause =
				error instanceof CapabilityError && error.code === CAPABILITY_ERROR_CODES.PROVIDER_FAILED
					? error.cause
					: error;
			report(
				"deny",
				signal.aborted
					? "aborted"
					: cause instanceof RuntimeToolExecutionError
						? cause.details.code
						: "write-failed",
			);
			signal.throwIfAborted();
			if (cause instanceof CapabilityError) throw writeDenied();
			throw cause;
		}
		report("allow", "committed");
	}

	async function read(operation: Operation, signal: AbortSignal): Promise<Buffer | TextWindow> {
		const start = performance.now();
		try {
			// 续对话的身份只能来自宿主回调；旧的在途授权不能跟着新会话走。
			const id = current();
			if (operation.sessionId !== id || lifetime.signal.aborted) throw readDenied();
			const client = accessFor(id);
			const result = await invocations.run(operation, () =>
				client.invoke(binary, { path: operation.path }, { signal }),
			);
			if (current() !== operation.sessionId || lifetime.signal.aborted || signal.aborted) throw readDenied();
			record("allow", operation.reason ?? "granted", performance.now() - start);
			const bytes = Buffer.from(result.data, "base64");
			return operation.window ? { ...operation.window, bytes } : bytes;
		} catch (error) {
			const cause =
				error instanceof CapabilityError && error.code === CAPABILITY_ERROR_CODES.PROVIDER_FAILED
					? error.cause
					: error;
			const reason = signal.aborted
				? "aborted"
				: lifetime.signal.aborted
					? "session-revoked"
					: cause instanceof RuntimeToolExecutionError
						? cause.details.code
						: "read-failed";
			record("deny", reason, performance.now() - start);
			if (signal.aborted) throw new Error("Operation aborted");
			if (lifetime.signal.aborted || cause instanceof CapabilityError) throw readDenied();
			throw cause;
		}
	}
	async function readLocal(path: string, request: ReadSourceRequest) {
		assertSubject(request.sessionId);
		if (!isAbsolute(path)) deny("invalid-target");
		const target = resolve(path);
		const { sessionId, signal } = request;
		if (!options.localReadPolicy) return read({ path: target, sessionId, range: request.range }, signal);
		const decision = options.localReadPolicy(target, sessionId);
		if (decision !== "allow" && decision !== "confirm") deny("local-reference-denied");
		if (decision === "confirm" && !options.confirmLocalRead) deny("no-interaction");
		const root = localRoots?.find((entry) => isPathInsideRoot(target, entry.path));
		if (!root?.verify) deny("invalid-target");
		// 本机引用必须保持宿主根内的原相对位置；不能沿链接把其他目录当作会话资料。
		const localSnapshot = await run(signal, async () => {
			const base = await root.verify?.();
			const snapshot = await captureReadTarget(target, root.path);
			if (
				!base ||
				snapshot.access.targetBoundary !== resolve(base, relative(root.path, target)) ||
				!snapshot.identity.isFile() ||
				snapshot.identity.nlink !== 1n
			)
				throw readDenied();
			return snapshot;
		});
		assertSubject(sessionId);
		signal.throwIfAborted();
		if (decision === "confirm" && !(await options.confirmLocalRead?.(target, signal))) deny("local-reference-denied");
		return read({ path: target, sessionId, localSnapshot, localDecision: decision, range: request.range }, signal);
	}
	function sandboxPermit(request: ReadSourceRequest) {
		assertSubject(request.sessionId);
		const permit = grants.getStore();
		if (!permit || permit.used || request.sessionId !== permit.sessionId || permit.signal.aborted)
			deny("invalid-permit");
		return permit;
	}
	// 字节读取已释放槽位，后处理重新准入，不在持有同一许可证时等待自己。
	const processRead: Source["processRead"] = (request, process) => {
		const permit = grants.getStore();
		const signal = permit ? AbortSignal.any([request.signal, permit.signal]) : request.signal;
		const check = async () => {
			if (permit) await checkPermit(permit, signal);
			assertSubject(request.sessionId);
			signal.throwIfAborted();
		};
		return run(signal, async () => {
			await check();
			const result = await process(signal);
			await check();
			return result;
		});
	};
	return {
		readLocal,
		runFileIO: run,
		runWrite,
		assertSubject,
		async readRemoteRevision(path, request) {
			assertSubject(request.sessionId);
			if (!remoteRead) deny("invalid-target");
			const result = await read(
				{ path, sessionId: request.sessionId, remote: true, revision: true },
				AbortSignal.any([request.signal, lifetime.signal]),
			);
			if (!Buffer.isBuffer(result)) throw new Error("Expected a complete file revision");
			return result;
		},
		async readRemote(path, request) {
			assertSubject(request.sessionId);
			if (!remoteRead) deny("invalid-target");
			return read({ path, sessionId: request.sessionId, remote: true, range: request.range }, request.signal);
		},
		fullAccess: {
			processRead,
			readSignal: lifetime.signal,
			resolveSourcePath(path, request) {
				assertSubject(request.sessionId);
				return resolveReadPath(path, cwd);
			},
			readSource: readLocal,
		},
		sandbox: {
			processRead,
			readSignal: lifetime.signal,
			resolveSourcePath(path, request) {
				const permit = sandboxPermit(request);
				// 不在许可后再次模糊匹配到同目录里另一个对象。
				if (path !== permit.requestedPath) deny("target-mismatch");
				return permit.snapshot.access.targetPath;
			},
			async readSource(path, request) {
				const permit = sandboxPermit(request);
				if (path !== permit.snapshot.access.targetPath) deny("target-mismatch");
				permit.used = true;
				return read(
					{ path, sessionId: request.sessionId, permit, range: request.range },
					AbortSignal.any([request.signal, permit.signal]),
				);
			},
		},
		async prepareRead(requestedPath, workspaceCwd, id, signal) {
			assertSubject(id);
			if (remoteRead || resolve(workspaceCwd) !== resolve(cwd)) deny("workspace-mismatch");
			const combined = AbortSignal.any([lifetime.signal, signal]);
			let target = requestedPath;
			try {
				const snapshot = await run(combined, async () => {
					if (!workspace) throw readDenied();
					const root = await workspace();
					target = resolveReadPath(requestedPath, cwd);
					const captured = await captureReadTarget(target, cwd);
					if (captured.access.workspaceRoot !== root) throw readDenied();
					return captured;
				});
				assertSubject(id);
				combined.throwIfAborted();
				let bound = false;
				return {
					access: snapshot.access,
					async run(execute, revalidate) {
						assertSubject(id);
						if (bound) deny("used-permit");
						bound = true;
						combined.throwIfAborted();
						const permit: Permit = {
							requestedPath,
							sessionId: id,
							snapshot,
							signal: combined,
							revalidate,
							used: false,
						};
						try {
							return await grants.run(permit, execute);
						} finally {
							permit.used = true;
						}
					},
				};
			} catch (error) {
				record("deny", "prepare-failed", 0);
				throw classifyReadError(error, requestedPath, target);
			}
		},
		dispose() {
			if (lifetime.signal.aborted) return;
			lifetime.abort();
			access.revoke();
			registration.dispose();
			grants.disable();
			invocations.disable();
		},
	};
}
