import { createHash } from "node:crypto";
import { isJsonValue } from "@earendil-works/chord/json";
import {
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	type Extension,
	GenerationTask,
	hook,
	InboxDoc,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-durable";
import { controls } from "./admission.js";
import { assistantMessage, request } from "./model.js";
import { managedOperations } from "./operation.js";
import { type ToolDeclaration, turnBinding } from "./product.js";
import type { DurableSession } from "./session.js";

export function sessionRegistry(session: DurableSession) {
	const {
		events,
		bridge,
		queue,
		binding: { read, sessionId },
	} = session;
	const registry = createRegistry();
	const pending = new Map<
		TaskId,
		{ startedAt: number; phases: { label: string; atMs: number }[]; toolCallId: string }
	>();
	const hooks = defineExtension({
		name: "tengen",
		hooks: [
			session.compaction.hook,
			hook(GenerationTask, {
				async beforeRequest({ messages }, api, context) {
					const turnId = session.readActiveTurnId();
					if (api.conversationId !== session.root.id || !turnId || !bridge.product) return;
					if (!context.abortSignal) throw new Error("Missing Turn cancellation");
					const view = request({ messages: [...messages] });
					await bridge.product.prepare(
						turnId,
						structuredClone(view.messages),
						[...session.projection.inputs],
						context.abortSignal,
						session.projection.document.identity.createdAt,
					);
				},
				async onYield(answer, api, context) {
					const turnId = session.readActiveTurnId();
					if (api.conversationId !== session.root.id || !turnId || !bridge.product || !context.abortSignal) return;
					if (queue.intent) delete queue.intent.continuation;
					const inbox = await api.snapshot(InboxDoc, api.conversationId, context);
					if (
						inbox?.items.length ||
						queue.intent?.stop ||
						queue.intent?.priorities?.length ||
						queue.readPendingMessageCount() ||
						context.abortSignal.aborted
					)
						return;
					const next = await bridge.product.continuation(turnId, assistantMessage(answer), context.abortSignal);
					const key = bridge.product?.lease.takeContinuationKey?.();
					if (!next || queue.intent?.stop || turnId !== session.readActiveTurnId()) return;
					if (key) {
						const digest = createHash("sha256").update(key).digest("hex");
						const state = await api.snapshot(controls, api.conversationId, context);
						if (state?.continuations?.[digest] || queue.intent?.stop || turnId !== session.readActiveTurnId())
							return;
						queue.intent = { ...queue.intent, run: session.projection.active, continuation: digest };
					}
					return { kind: "continue", continue: next };
				},
			}),
			hook(ToolTask, {
				async beforeTool(call, api, context) {
					const product = bridge.product;
					if (api.conversationId !== session.root.id) return;
					const operation = session.binding.operations?.tools.find((op) => op.name === call.name);
					if (!product) return operation ? { block: "operation_denied" } : undefined;
					try {
						const turnId = session.readActiveTurnId();
						const signal = context.abortSignal;
						const tool = product.tool(call.name);
						if (!tool) return { block: "tool_not_loaded" };
						if (operation) {
							if (!product.activeNames().includes(call.name)) return { block: "tool_not_loaded" };
							if (
								!signal ||
								(operation.plugin && !product.lease.invokeOperation) ||
								(operation.supportsParallelToolCalls && !tool.supportsParallelToolCalls) ||
								!(await product.lease.authorizeOperation?.(
									tool,
									structuredClone(call.arguments),
									signal,
									operation.target,
								))
							)
								return { block: "operation_denied" };
						}
						if (
							!turnId ||
							!signal ||
							!(await product.lease.snapshot.toolPolicy.authorize(
								{ sessionId, turnId, toolName: call.name, input: structuredClone(call.arguments) },
								signal,
							))
						)
							return { block: "tool_denied" };
						product.check();
						signal.throwIfAborted();
					} catch {
						return { block: "tool_authorization_failed" };
					}
				},
			}),
		],
	});
	registry.install(hooks);
	function registration(definition: ToolDeclaration) {
		const toolName = definition.name;
		return defineTool({
			name: toolName,
			description: definition.description,
			parameters: definition.inputSchema,
			replay: "unsafe",
			executionMode: definition.supportsParallelToolCalls ? "parallel" : "sequential",
			async execute(args, api, context) {
				const turnId = session.readActiveTurnId();
				const product = bridge.product;
				const signal =
					context.abortSignal &&
					(product?.lease.revoked
						? AbortSignal.any([context.abortSignal, product.lease.revoked])
						: context.abortSignal);
				const toolCallId = api.callId;
				const startedAt = Date.now();
				const phases: { label: string; atMs: number }[] = [];
				pending.set(api.taskId, { startedAt, phases, toolCallId });
				events.emit({ type: "tool.start", toolName, toolCallId, startedAt, args: structuredClone(args) });
				try {
					const tool = product ? product.tool(toolName) : read;
					if (
						!turnId ||
						!signal ||
						!tool ||
						tool.name !== toolName ||
						!args ||
						typeof args !== "object" ||
						Array.isArray(args) ||
						api.conversationId !== session.root.id
					)
						throw new Error("Missing tool binding");
					signal.throwIfAborted();
					const values = Object.fromEntries(Object.entries(args));
					const current = () =>
						!signal.aborted && session.readActiveTurnId() === turnId && pending.has(api.taskId);
					const input = tool.validateInput?.(values) ?? values;
					product?.check();
					signal.throwIfAborted();
					const result = await tool.execute({
						sessionId,
						turnId,
						toolCallId,
						input,
						signal,
						messages: product?.request().messages,
						onUpdate(partialResult) {
							if (current()) events.emit({ type: "tool.update", toolName, toolCallId, partialResult });
						},
						reportPhase(label) {
							if (!current()) return;
							const atMs = Date.now() - startedAt;
							phases.push({ label, atMs });
							events.emit({ type: "tool.phase", toolName, toolCallId, label, atMs });
						},
					});
					signal.throwIfAborted();
					product?.check();
					// 插件可以正常返回 void，旧合同的 details.result 此时为 undefined。与 JSON 一样省略可选空字段，不放宽对非法值的拒绝。
					const raw = result.details;
					const details =
						raw && typeof raw === "object" && Object.getPrototypeOf(raw) === Object.prototype
							? Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined))
							: raw;
					if (!current() || (details !== undefined && !isJsonValue(details)))
						throw new Error("Invalid tool result");
					const payload = !result.isError ? product?.lease.stagedTool?.(toolCallId) : undefined;
					if (payload !== undefined) {
						if (!isJsonValue(payload)) throw new Error("Invalid product effect");
						await api.commit(async (tx) => {
							const task = await tx.task(api.taskId);
							const ref = await tx.doc(turnBinding, api.conversationId);
							if (!task?.owner || task.abortRequested || !current() || ref.turnId !== turnId)
								throw new Error("Expired product effect");
							ref.effects ??= [];
							ref.effects.push({
								task: api.taskId,
								generation: task.owner,
								callId: toolCallId,
								toolName,
								payload,
							});
						}, context);
					}
					return {
						output: [...result.content],
						isError: result.isError ?? false,
						...(details !== undefined && { details }),
					};
				} catch {
					const code =
						toolName === "read"
							? signal?.aborted
								? "read_cancelled"
								: "managed_read_failed"
							: signal?.aborted
								? "tool_cancelled"
								: "tool_failed";
					return { output: [{ type: "text" as const, text: code }], isError: true };
				}
			},
		});
	}
	let catalog: Extension | undefined;
	function install(tools: readonly ToolDeclaration[]) {
		if (catalog) registry.uninstall(catalog);
		catalog = defineExtension({
			name: "tengen.catalog",
			tools: tools
				.filter(
					(t) => t.name !== "subagent_master" && !session.binding.operations?.tools.some((o) => o.name === t.name),
				)
				.map(registration),
		});
		registry.install(catalog);
	}
	install([read]);
	if (session.binding.operations)
		registry.install(
			managedOperations(session, session.binding.operations, (taskId, toolName, toolCallId, args) => {
				const startedAt = Date.now();
				pending.set(taskId, { startedAt, phases: [], toolCallId });
				events.emit({ type: "tool.start", toolCallId, toolName, startedAt, args: structuredClone(args) });
			}),
		);
	bridge.onCatalog = (product) => install(product.catalog());
	// 只有真实 Task 的结果 Entry 落盘后才对外结算。
	function committed(entry: EntryRecord) {
		const message = entry.model?.[0];
		if (message?.role !== "toolResult" || !entry.byTaskId) return;
		const timing = pending.get(entry.byTaskId);
		if (!timing) return;
		pending.delete(entry.byTaskId);
		if (timing.toolCallId !== message.toolCallId) throw new Error("Durable tool identity mismatch");
		const turnId = session.readActiveTurnId();
		if (turnId && !message.isError && !bridge.product?.lease.revoked?.aborted)
			bridge.product?.lease.committedTool?.(turnId, message.toolCallId);
		events.emit({
			type: "tool.end",
			...timing,
			toolName: message.toolName,
			isError: message.isError,
			durationMs: Date.now() - timing.startedAt,
			result: { content: message.content, details: message.details },
		});
	}
	return { registry, committed, clear: () => pending.clear() };
}
