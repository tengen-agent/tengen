import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import {
	type CommitChange,
	defineExtension,
	defineSignal,
	defineTool,
	ROOT_CONVERSATION_ID,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-durable";
import { str } from "@earendil-works/pi-schema";
import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import { canonical, controls } from "./admission.js";
import type { DurableHostBinding } from "./ports.js";
import type { DurableSession } from "./session.js";

type Key = { operationId: string; taskId: string; callId: string; target: string; digest: string };
export type OperationKey = Key;
export type Receipt = { operationId: string; status: string; output?: string };
/** 不接受任意工具执行函数。该端口只能接到已持久登记并能按原身份查询的 Host。 */
export interface DurableOperations {
	readonly subject: string;
	readonly tools: readonly {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
		target: string;
		supportsParallelToolCalls?: boolean;
		/** 仅接纳由可信宿主声明、按原贡献版本查询的文本作业。 */
		plugin?: { pluginId: string; toolId: string; activationId: string };
	}[];
	start(key: Key, input: JsonValue): Promise<Receipt>;
	get(key: Key): Promise<Receipt>;
	cancel(key: Key): Promise<Receipt>;
	/** 通知不能替代原结果，唤醒后必须查询。 */
	wait?(key: Key, signal: AbortSignal): Promise<void>;
}
export const memo = "tengen.operation";
export const sourceMemo = "tengen.operation.source";
const ready = defineSignal({ name: "tengen.operation.ready", version: 1, schema: str() });

export function observeOperation(
	session: DurableSession,
	change: CommitChange,
	signal: AbortSignal,
	subscribed: Set<TaskId>,
) {
	if (
		change.type !== "task" ||
		change.value.conversationId !== ROOT_CONVERSATION_ID ||
		change.value.kind !== ToolTask.definition.name ||
		change.value.state.status !== "sleeping"
	)
		return;
	const task = change.value;
	const key = task.memos?.[memo];
	if (isKey(key) && key.taskId === String(task.id)) subscribeOperation(session, task.id, key, signal, subscribed);
}
export function subscribeOperation(
	session: DurableSession,
	task: TaskId,
	key: Key,
	signal: AbortSignal,
	subscribed: Set<TaskId>,
	completed = false,
) {
	// signal 也提交一次仍是 sleeping 的 Task；同一 Tool Task 只允许一次 park 和一次唤醒。
	if (subscribed.has(task)) return;
	subscribed.add(task);
	const turn = session.readActiveTurnId();
	const current = () => !signal.aborted && turn && turn === session.readActiveTurnId();
	// 只有持久 park 提交后才接收通知；旧回调始终指向原 Task。
	void Promise.resolve()
		.then(async () => {
			if (!current()) return;
			if (!completed) await session.binding.operations?.wait?.(key, signal);
			if (current()) await session.harness.signal(task, ready, key.operationId, key.operationId, ctx);
		})
		.catch(() => {
			if (current()) session.quarantine(key.operationId);
		});
}
export function isKey(value: unknown): value is Key {
	return (
		object(value) &&
		[value.operationId, value.taskId, value.callId, value.target, value.digest].every(
			(v) => typeof v === "string" && v.length > 0,
		)
	);
}
export function hash(data: string) {
	return createHash("sha256").update(data).digest("hex");
}
export function identity(binding: DurableHostBinding, task: TaskId, callId: string, target: string, input: JsonValue) {
	const { sessionId, agentId, revision, operations } = binding;
	const taskId = String(task);
	const operationId = hash(JSON.stringify([sessionId, agentId, operations?.subject, revision, taskId, callId]));
	return { operationId, taskId, callId, target, digest: hash(canonical(input)) };
}
export function terminal(key: Key, result: Receipt) {
	return (
		result.operationId === key.operationId &&
		["succeeded", "failed", "cancelled"].includes(result.status) &&
		(result.output === undefined || typeof result.output === "string")
	);
}
export function managedOperations(
	session: DurableSession,
	host: DurableOperations,
	started: (task: TaskId, name: string, callId: string, args: JsonValue) => void,
) {
	if (
		!host.subject.trim() ||
		host.tools.some((tool) => !tool.target.trim() || ["read", "subagent_master"].includes(tool.name))
	)
		throw new Error("Invalid operation binding");
	return defineExtension({
		name: "tengen.operation",
		tools: host.tools.map(({ target, supportsParallelToolCalls, plugin, ...tool }) =>
			defineTool({
				...tool,
				replay: "safe",
				// Host 最多 16 KiB 短文本；即使全部是换行也不能在 Entry 中二次裁剪。
				outputLimits: { maxBytes: 16 * 1024, maxLines: 16 * 1024 + 1 },
				executionMode: supportsParallelToolCalls ? "parallel" : "sequential",
				callers: ["model"],
				async cancel(_args, api, context) {
					const key = await api.memo(memo, context);
					if (isKey(key) && key.taskId === String(api.taskId)) await host.cancel(key);
				},
				async execute(args, api, context) {
					if (api.conversationId !== ROOT_CONVERSATION_ID || !context.abortSignal || !isJsonValue(args))
						throw new Error("Invalid operation context");
					const turn = session.readActiveTurnId();
					const product = session.bridge.product;
					const prior = await api.memo(memo, context);
					const source = identity(session.binding, api.taskId, api.callId, target, args);
					let issued: Key | undefined;
					let receipt: Receipt | undefined;
					let active = true;
					const issue = async (input: unknown, signal: AbortSignal) => {
						if (issued || !active || !isJsonValue(input)) throw new Error("Invalid operation input");
						signal.throwIfAborted();
						if (plugin && !prior && !isDeepStrictEqual(input, args)) {
							if (
								!turn ||
								!product ||
								!(await product.lease.snapshot.toolPolicy.authorize(
									{
										sessionId: session.binding.sessionId,
										turnId: turn,
										toolName: tool.name,
										input: structuredClone(input),
									},
									signal,
								))
							)
								throw new Error("Operation authorization denied");
							product.check();
							signal.throwIfAborted();
						}
						const key =
							prior && isKey(prior) ? prior : identity(session.binding, api.taskId, api.callId, target, input);
						issued = key;
						if (plugin && !prior) await api.memo(sourceMemo, source.digest, context);
						const bound = prior ?? (await api.memo(memo, key, context));
						if (
							!isDeepStrictEqual(key, bound) ||
							key.operationId !== source.operationId ||
							key.target !== target ||
							key.callId !== api.callId ||
							key.taskId !== String(api.taskId) ||
							(plugin ? (await api.memo(sourceMemo, context)) !== source.digest : key.digest !== source.digest)
						)
							throw new Error("Operation identity changed");
						await api.commit(async (tx) => {
							const state = await tx.doc(controls, api.conversationId);
							state.operations ??= [];
							const registered = state.operations.find((op) => op.taskId === key.taskId);
							if (registered && !isDeepStrictEqual({ ...registered }, key))
								throw new Error("Operation reference changed");
							if (!registered) state.operations.push(key);
						}, context);
						product?.check();
						signal.throwIfAborted();
						if (!active || !turn || turn !== session.readActiveTurnId()) throw new Error("Expired operation");
						const cancel = () => {
							void host.cancel(key).catch(() => {
								if (turn === session.readActiveTurnId()) session.quarantine(key.operationId);
								else console.warn("Retired operation cancellation unconfirmed");
							});
						};
						signal.addEventListener("abort", cancel, { once: true });
						try {
							receipt = prior ? await host.get(key) : await host.start(key, input).catch(() => host.get(key));
							if (receipt.operationId !== key.operationId || !active) throw new Error("Unverified operation");
							product?.check();
							signal.throwIfAborted();
							if (plugin && !prior && !terminal(key, receipt)) return undefined;
							return receipt.output ?? receipt.status;
						} finally {
							signal.removeEventListener("abort", cancel);
						}
					};
					try {
						if (!prior) started(api.taskId, tool.name, api.callId, args);
						const signal = product?.lease.revoked
							? AbortSignal.any([context.abortSignal, product.lease.revoked])
							: context.abortSignal;
						let projected: RuntimeToolResult | undefined;
						if (plugin && !prior) {
							const action = product?.tool(tool.name);
							if (!turn || !action || !product?.lease.invokeOperation || !object(args))
								throw new Error("Missing operation binding");
							const reply = await product.lease.invokeOperation(
								action,
								{
									sessionId: session.binding.sessionId,
									turnId: turn,
									toolCallId: api.callId,
									input: args,
									messages: product.request().messages,
									signal,
								},
								issue,
							);
							if ("finish" in reply) product.deferred.set(api.taskId, reply);
							else projected = reply;
						} else await issue(args, signal);
						const result: Receipt | undefined = receipt;
						const key = issued;
						if (!result || !key) throw new Error("Operation not dispatched");
						if (host.wait && !api.wake && ["accepted", "waiting", "running"].includes(result.status))
							return { kind: "sleep", signals: [ready.key(key.operationId)] };
						if (!terminal(key, result)) throw new Error("Operation unresolved");
						const raw = {
							content: [{ type: "text" as const, text: result.output ?? result.status }],
							isError: result.status !== "succeeded",
						};
						if (plugin && prior) {
							const post = product?.deferred.get(api.taskId);
							if (!post) throw new Error("Original operation hooks unavailable");
							product?.deferred.delete(api.taskId);
							projected = await post.finish(raw, signal);
						}
						product?.check();
						signal.throwIfAborted();
						const output = [...(projected?.content ?? raw.content)];
						if (
							plugin &&
							(!projected ||
								output.length !== 1 ||
								output[0].type !== "text" ||
								Buffer.byteLength(output[0].text) > 16 * 1024)
						)
							throw new Error("Unverified result projection");
						return {
							output,
							isError: raw.isError || projected?.isError === true,
							details: {
								operationId: key.operationId,
								status: result.status,
								digest: key.digest,
								resource: hash(target),
								...(plugin && {
									receipt: hash(JSON.stringify([result.status, result.output])),
									projection: hash(JSON.stringify(output)),
								}),
							},
						};
					} catch {
						if (issued && turn && session.readActiveTurnId() === turn) session.quarantine(source.operationId);
						return {
							details: issued ? undefined : ({ notIssued: true, source: source.operationId } as JsonValue),
							output: [{ type: "text" as const, text: issued ? "operation_unknown" : "operation_denied" }],
							isError: true,
						};
					} finally {
						active = false;
					}
				},
			}),
		),
	});
}

export function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
