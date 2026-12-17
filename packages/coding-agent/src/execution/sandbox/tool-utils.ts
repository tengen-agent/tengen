import { dirname, isAbsolute } from "node:path";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import type { SandboxPermissionRequest, SandboxSessionGrantEntry } from "@tengen/runtime-core/sandbox";
import type { CodingToolRegistration } from "@tengen/runtime-tools";
import type { CodingAgentSandboxToolSet } from "../../composition/contracts/session-execution-environment.js";
import { isHostFileMutation } from "../../tool-policy/platform-tool-declarations.js";
import type { CodingAgentSandboxAuthorizationPort } from "./authorization-contract.js";
import {
	APPROVAL_TIMEOUT_MS,
	type CodingAgentSandboxPermissionContext,
	confirmSandboxPermission,
	isSensitiveSandboxRequest,
} from "./permission-policy.js";

export interface SandboxRuntimeToolOptions {
	readonly cwd: string;
	readonly authorization: CodingAgentSandboxAuthorizationPort;
	readonly toolSet: CodingAgentSandboxToolSet;
	/** Resolves the current session id at execute-time. Required for session-scoped grant cache. */
	readonly getSessionId?: () => string | undefined;
}

export function createSandboxToolRegistrations(options: SandboxRuntimeToolOptions): readonly CodingToolRegistration[] {
	return [
		withTool(options.toolSet.read, wrapWorkspaceGuard(options.toolSet.read.tool, options)),
		withTool(options.toolSet.write, wrapWorkspaceGuard(options.toolSet.write.tool, options)),
		withTool(options.toolSet.edit, wrapWorkspaceGuard(options.toolSet.edit.tool, options)),
		withTool(options.toolSet.command, wrapShellPermissionGuard(options.toolSet.command.tool, options)),
	];
}

function withTool<TInput extends object>(
	registration: CodingToolRegistration<TInput>,
	tool: RuntimeToolDefinition<TInput>,
): CodingToolRegistration<TInput> {
	return { ...registration, tool };
}

/** dir_tree 是当前注册名，tree 保留给旧工具；递归读取还需检查根下的敏感目录。 */
const RECURSIVE_TOOL_NAMES: ReadonlySet<string> = new Set(["glob", "grep", "find", "dir_tree", "tree"]);

/** read 归会话注册，其余只读工具由组合层转交同一沙箱守卫。 */
export function isCompositionReadOnlyTool(toolName: string): boolean {
	return toolName === "ls" || RECURSIVE_TOOL_NAMES.has(toolName);
}

function isReadOnlyTool(toolName: string): boolean {
	return toolName === "read" || isCompositionReadOnlyTool(toolName);
}

function readStringParam(params: unknown, name: string): string | undefined {
	if (!params || typeof params !== "object" || !(name in params)) return undefined;
	const value = (params as Record<string, unknown>)[name];
	return typeof value === "string" ? value : undefined;
}

/** glob 的绝对 pattern 会取代 path 成为搜索根：取第一个通配符之前的目录。 */
function globPatternRoot(pattern: string | undefined): string | undefined {
	if (!pattern || !isAbsolute(pattern)) return undefined;
	const wildcard = pattern.search(/[*?[{]/);
	const literalPrefix = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
	// 前缀可能停在半个文件名上（/home/u/.s*），它所在的目录才是搜索根。
	return dirname(`${literalPrefix}*`);
}

/** ls 和递归搜索工具省略路径或传入空路径时均访问工作区根。 */
function resolveGuardedPath(toolName: string, params: unknown): string | undefined {
	if (toolName === "glob") {
		const patternRoot = globPatternRoot(readStringParam(params, "pattern"));
		if (patternRoot) return patternRoot;
	}
	const path = readStringParam(params, "path");
	return isCompositionReadOnlyTool(toolName) ? path || "." : path;
}

const sandboxPermissionWaiters = new Map<string, Set<() => void>>();

/**
 * 同一会话内并发工具同时触发沙箱授权时按会话串行化确认：
 * 前一个请求若获批 `allow_session`，后续请求重查缓存后可直接放行，避免连续弹出重复授权窗。
 */
async function withSessionPermissionLock<T>(
	sessionId: string | undefined,
	signal: AbortSignal,
	task: () => Promise<T>,
): Promise<T> {
	signal.throwIfAborted();
	if (!sessionId) return task();
	// 存在集合即表示有人持锁。取消只移除自己的等待，不得替仍在审批的前序请求释放锁。
	let waiters = sandboxPermissionWaiters.get(sessionId);
	if (waiters) {
		const queue = waiters;
		await new Promise<void>((resolve, reject) => {
			const abort = () => {
				queue.delete(admit);
				reject(signal.reason);
			};
			const admit = () => {
				signal.removeEventListener("abort", abort);
				resolve();
			};
			queue.add(admit);
			signal.addEventListener("abort", abort, { once: true });
		});
	} else {
		waiters = new Set();
		sandboxPermissionWaiters.set(sessionId, waiters);
	}
	try {
		signal.throwIfAborted();
		return await task();
	} finally {
		const next = waiters.values().next().value;
		if (next) {
			waiters.delete(next);
			next();
		} else {
			sandboxPermissionWaiters.delete(sessionId);
		}
	}
}

function createPermissionContext(
	authorization: CodingAgentSandboxAuthorizationPort,
): CodingAgentSandboxPermissionContext {
	return { authorization };
}

// 目录在准入时会用绑定后的工具替换原注册。仅包装原 execute 会丢失沙箱守卫。
function guardTurnBinding<TInput extends object>(
	tool: RuntimeToolDefinition<TInput>,
	guard: (bound: RuntimeToolDefinition<TInput>) => RuntimeToolDefinition<TInput>,
): Pick<RuntimeToolDefinition<TInput>, "bindForTurn"> {
	const bind = tool.bindForTurn;
	if (!bind) return {};
	return {
		bindForTurn(context) {
			const binding = bind.call(tool, context);
			return { tool: guard(binding.tool), release: () => binding.release() };
		},
	};
}

export function wrapWorkspaceGuard<TInput extends object>(
	tool: RuntimeToolDefinition<TInput>,
	options: SandboxRuntimeToolOptions,
): RuntimeToolDefinition<TInput> {
	return {
		...tool,
		...guardTurnBinding(tool, (bound) => wrapWorkspaceGuard(bound, options)),
		async execute(request) {
			const current = () => (options.getSessionId ? options.getSessionId() : request.sessionId);
			const sessionId = current();
			request.signal.throwIfAborted();
			if (!sessionId || request.sessionId !== sessionId)
				throw new Error("Access denied by sandbox: invalid session");
			const requestedPath = resolveGuardedPath(tool.name, request.input);
			const host = options.toolSet.hostServices;
			const mutation = isHostFileMutation(tool.name);
			if (mutation && (!requestedPath || !host.prepareWrite)) {
				throw new Error("Access denied by sandbox: cannot verify file mutation");
			}
			if (!requestedPath) return tool.execute(request);
			const tree = tool.name === "dir_tree" || tool.name === "tree";
			const originalInput = JSON.stringify(request.input);
			const sameRequest = () =>
				current() === sessionId &&
				request.sessionId === sessionId &&
				JSON.stringify(request.input) === originalInput;
			const prepared =
				tool.name === "read" && host.prepareRead
					? await host.prepareRead(requestedPath, options.cwd, request.sessionId, request.signal)
					: mutation && host.prepareWrite
						? await host.prepareWrite(requestedPath, options.cwd, request.sessionId, request.signal)
						: tree && host.prepareTree
							? await host.prepareTree(requestedPath, options.cwd, request.signal)
							: undefined;
			const access = prepared?.access ?? (await host.resolveWorkspacePathAccess(requestedPath, options.cwd));
			const execute = () => tool.execute(request);
			const run = async (check?: () => boolean | Promise<boolean>) => {
				if (prepared) return prepared.run(execute, async () => (!check || (await check())) && sameRequest());
				// 没有宿主预备端口的只读工具也可能等过审批，不能沿用等待前解析的链接和许可。
				const fresh = await host.resolveWorkspacePathAccess(requestedPath, options.cwd);
				const checked = check?.() ?? true;
				const allowed = typeof checked === "boolean" ? checked : await checked;
				request.signal.throwIfAborted();
				if (
					!allowed ||
					!sameRequest() ||
					fresh.workspaceRoot !== access.workspaceRoot ||
					fresh.allowed !== access.allowed ||
					fresh.targetBoundary !== access.targetBoundary ||
					fresh.targetPath !== access.targetPath
				) {
					throw new Error("Access denied by sandbox: read request changed or permission revoked");
				}
				return execute();
			};
			const artifact = () => isSessionReadOnlyTarget(tool.name, access, host);
			if (artifact()) return run(artifact);
			host.assertPathNotDenied(access.targetBoundary, tool.name);
			host.assertPathNotDenied(access.targetPath, tool.name);
			if (RECURSIVE_TOOL_NAMES.has(tool.name)) host.assertSearchRootNotDenied(access.targetBoundary, tool.name);
			if (access.allowed) return run();
			const readRoot = () => sessionReadRoot(tool.name, sessionId, access.targetBoundary, host, request.signal);
			const root = await readRoot();
			if (root !== undefined) return run(async () => (await readRoot()) === root);

			const permission: SandboxPermissionRequest = {
				capability: isReadOnlyTool(tool.name) ? "file.read" : "file.write",
				toolName: tool.name,
				target: requestedPath,
				resolvedTarget: access.targetBoundary,
				grantRoot: access.targetBoundary,
				reason: `${tool.name} target is outside the workspace sandbox`,
			};
			const cached = () => {
				const grant = sessionId ? host.findSessionGrant(sessionId, permission) : undefined;
				if (mutation && grant && !prepared?.matchesGrant?.(grant)) return undefined;
				// 文件许可不授予同名目录中的其他文件。
				return (mutation || tool.name === "read") && grant?.grantRoot !== access.targetBoundary ? undefined : grant;
			};
			const runWithGrant = async (grant: SandboxSessionGrantEntry) => {
				const result = await run(() => cached()?.id === grant.id);
				if (prepared?.committed) prepared.bindGrant?.(grant);
				return result;
			};
			const prior = cached();
			if (prior) return runWithGrant(prior);
			const grant = await withSessionPermissionLock(sessionId, request.signal, async () => {
				const existing = cached();
				if (existing) return existing;
				const decision = await confirmSandboxPermission(
					createPermissionContext(options.authorization),
					sessionId,
					permission,
					host.isDeniedPath,
					request.signal,
				);
				request.signal.throwIfAborted();
				if (decision === "deny") return false;
				if (
					decision === "allow_session" &&
					sessionId &&
					!isSensitiveSandboxRequest(permission, host.isDeniedPath)
				) {
					// 在确认同一目标之前不发布可被其他调用复用的许可。
					const result = await run();
					request.signal.throwIfAborted();
					if (current() !== sessionId) throw new Error("Sandbox session changed");
					if (!mutation || prepared?.committed) {
						const entry = host.addSessionGrant(sessionId, permission);
						prepared?.bindGrant?.(entry);
					}
					return { result };
				}
				return true;
			});
			if (grant === true) return run();
			if (grant === false) {
				throw new Error(
					`Access denied by sandbox: "${requestedPath}" is outside workspace root for tool "${tool.name}".` +
						`\nworkspace=${access.workspaceRoot}\nresolved=${access.targetBoundary}`,
				);
			}
			if ("result" in grant) return grant.result;
			return runWithGrant(grant);
		},
	};
}

/**
 * 只读工具读本会话自己的产物（工具完整结果、后台任务日志）。请求路径与其真实路径边界都要落在里面，
 * 软链接不能把读取引到产物目录之外。
 */
function isSessionReadOnlyTarget(
	toolName: string,
	access: { readonly targetPath: string; readonly targetBoundary: string },
	hostServices: CodingAgentSandboxToolSet["hostServices"],
): boolean {
	if (!isReadOnlyTool(toolName) || !hostServices.isSessionReadOnlyPath) return false;
	return (
		hostServices.isSessionReadOnlyPath(access.targetPath) && hostServices.isSessionReadOnlyPath(access.targetBoundary)
	);
}

/** 只读工具享受会话级额外可读根目录；write/edit 仍逐次确认。 */
async function sessionReadRoot(
	toolName: string,
	sessionId: string | undefined,
	targetBoundary: string,
	hostServices: CodingAgentSandboxToolSet["hostServices"],
	signal: AbortSignal,
): Promise<string | undefined> {
	if (!isReadOnlyTool(toolName) || !sessionId || !hostServices.findSessionReadRoot) return undefined;
	signal.throwIfAborted();
	// 宿主查询不接收取消信号；取消只终止当前等待，迟到结果不能触发审批。
	let abort!: () => void;
	const cancelled = new Promise<undefined>((resolve) => {
		abort = () => resolve(undefined);
	});
	signal.addEventListener("abort", abort, { once: true });
	let root: string | undefined;
	try {
		root = await Promise.race([hostServices.findSessionReadRoot(sessionId, targetBoundary), cancelled]);
	} catch {
		// 无法核实额外根时仍需经过正常审批。
		root = undefined;
	} finally {
		signal.removeEventListener("abort", abort);
	}
	signal.throwIfAborted();
	return root;
}

function sameShellTargets(
	before: readonly SandboxPermissionRequest[],
	after: readonly SandboxPermissionRequest[],
): boolean {
	return (
		before.length === after.length &&
		before.every((permission, index) => {
			const target = after[index];
			return (
				target.target === permission.target &&
				target.resolvedTarget === permission.resolvedTarget &&
				target.grantRoot === permission.grantRoot &&
				target.capability === permission.capability &&
				target.toolName === permission.toolName &&
				target.command === permission.command
			);
		})
	);
}

export function wrapShellPermissionGuard<TInput extends object>(
	tool: RuntimeToolDefinition<TInput>,
	options: SandboxRuntimeToolOptions,
): RuntimeToolDefinition<TInput> {
	return {
		...tool,
		...guardTurnBinding(tool, (bound) => wrapShellPermissionGuard(bound, options)),
		async execute(request) {
			const { signal, sessionId } = request;
			const {
				cwd,
				toolSet: { hostServices: host },
			} = options;
			const current = () => (options.getSessionId ? options.getSessionId() : request.sessionId);
			signal.throwIfAborted();
			if (!sessionId || current() !== sessionId) throw new Error("Access denied by sandbox: invalid session");
			const originalInput = JSON.stringify(request.input);
			const raw = readStringParam(request.input, "command");
			if (!raw) throw new Error("Access denied by sandbox: missing command");
			const prepared = host.prepareCommand?.(raw);
			const command = prepared?.command ?? raw;
			const collect = () => host.collectShellWritePermissionRequests(command, cwd);
			const permissions = collect().map((permission) => Object.freeze({ ...permission }));
			const deadline = Date.now() + APPROVAL_TIMEOUT_MS;
			const cached = new Map<SandboxPermissionRequest, string>();
			const pending = new Map<string, SandboxPermissionRequest>();
			const sameRequest = () =>
				!signal.aborted &&
				Date.now() < deadline &&
				options.cwd === cwd &&
				current() === sessionId &&
				request.sessionId === sessionId &&
				JSON.stringify(request.input) === originalInput;
			const valid = () => {
				if (!sameRequest() || !sameShellTargets(permissions, collect())) return false;
				for (const [permission, id] of cached) {
					if (host.findSessionGrant(sessionId, permission)?.id !== id) return false;
				}
				return true;
			};
			const changed = () => new Error("Access denied by sandbox: command changed or permission expired or revoked");
			if (permissions.length) {
				await withSessionPermissionLock(sessionId, signal, async () => {
					for (const permission of permissions) {
						signal.throwIfAborted();
						const root = permission.grantRoot ?? permission.resolvedTarget;
						if (pending.has(root)) continue;
						const grant = host.findSessionGrant(sessionId, permission);
						if (grant) {
							cached.set(permission, grant.id);
							continue;
						}
						if (!sameRequest()) throw changed();
						const decision = await confirmSandboxPermission(
							createPermissionContext(options.authorization),
							sessionId,
							permission,
							host.isDeniedPath,
							signal,
							deadline,
						);
						signal.throwIfAborted();
						if (decision === "deny") {
							throw new Error(
								`Access denied by sandbox: shell command requires write permission outside workspace.` +
									`\ntarget=${permission.target}\nresolved=${permission.resolvedTarget}` +
									(permission.grantRoot ? `\ngrantRoot=${permission.grantRoot}` : ""),
							);
						}
						if (decision === "allow_session" && !isSensitiveSandboxRequest(permission, host.isDeniedPath))
							pending.set(root, permission);
					}
				});
			}
			signal.throwIfAborted();
			if (!valid()) throw changed();
			// 不在等待审批时申请进程槽。授权只在宿主准入且确认同一目标后发布，不得因等待而复活已撤销的许可。
			const revalidate = () => {
				if (!valid()) return false;
				for (const permission of pending.values())
					cached.set(permission, host.addSessionGrant(sessionId, permission).id);
				pending.clear();
				return true;
			};
			const execute = () => {
				if (prepared) return prepared.run(() => tool.execute(request), revalidate);
				if (!revalidate()) throw changed();
				return tool.execute(request);
			};
			const roots = [...new Set(permissions.flatMap(({ grantRoot }) => (grantRoot ? [grantRoot] : [])))];
			return roots.length
				? host.runWithShellGrant(cwd, { allowReadRoots: roots, allowWriteRoots: roots }, execute)
				: execute();
		},
	};
}
