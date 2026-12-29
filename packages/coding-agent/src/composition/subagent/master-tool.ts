import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { RuntimeToolDefinition, RuntimeToolResult } from "@tengen/runtime-core/kernel";
import type { SubagentCoordinator } from "@tengen/runtime-subagents";
import { ToolCallDescriptionSchema } from "@tengen/runtime-tools/coding";
import type { CodingAgentSubagentSnapshot, CodingAgentWorkflowDispatchRequest } from "../../runtime-contracts/index.js";
import { CODING_AGENT_MODEL_TOOL_ORDER } from "../../tool-policy/model-tool-order.js";
import type { CodingAgentSubagentProfile } from "../contracts/index.js";
import type { ManagedDispatch } from "./managed-dispatch.js";
import type { CodingAgentSubagentStatePersistence } from "./state-persistence.js";

const MAX_BATCH_SIZE = 8;
const text = Type.String({ minLength: 1, pattern: "\\S" });
const line = Type.String({ minLength: 1, maxLength: 120, pattern: "^[^\\r\\n\\t]*\\S[^\\r\\n\\t]*$" });
const task = Type.Object(
	{
		type: text,
		summary: line,
		prompt: text,
		name: Type.Optional(line),
		model: Type.Optional(text),
		thinking_level: Type.Optional(text),
		scope: Type.Optional(
			Type.String({
				description:
					"Relative write path. Omit for read-only types. When a batch has 2+ tasks whose type has needs_scope_in_parallel (see list_types), each of them needs a non-overlapping scope.",
			}),
		),
		todos: Type.Optional(Type.Array(text, { minItems: 1 })),
	},
	{ additionalProperties: false },
);
export type DispatchItem = Static<typeof task>;
const positive = Type.Integer({ minimum: 1 });
const schema = Type.Object(
	{
		description: ToolCallDescriptionSchema,
		action: Type.Union(
			["capacity", "list_types", "dispatch", "list", "stop", "append", "result"].map((a) => Type.Literal(a)),
		),
		tasks: Type.Optional(Type.Array(task, { minItems: 1, maxItems: MAX_BATCH_SIZE })),
		id: Type.Optional(text),
		ids: Type.Optional(Type.Array(text, { minItems: 1 })),
		prompt: Type.Optional(text),
		summary: Type.Optional(line),
		mode: Type.Optional(Type.Union([Type.Literal("queue"), Type.Literal("immediate")])),
		round: Type.Optional(Type.Union([Type.Literal("last"), Type.Literal("all"), positive])),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
		limit: Type.Optional(positive),
	},
	{ additionalProperties: false },
);
const fields: Record<string, string[]> = {
	capacity: [],
	list_types: [],
	list: [],
	dispatch: ["tasks"],
	stop: ["ids"],
	append: ["id", "prompt", "mode", "summary"],
	result: ["id", "round", "offset", "limit"],
};
function json(value: unknown): RuntimeToolResult {
	return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
}
function summary(s: CodingAgentSubagentSnapshot) {
	return {
		id: s.id,
		type: s.agentType,
		name: s.alias,
		status: s.status,
		summary: s.title ?? s.taskName,
		result_count: s.resultCount ?? 0,
		queued_count: s.queuedCount ?? 0,
		model: s.modelKey,
		thinking_level: s.thinkingLevel,
		batch_id: s.batchId,
	};
}
// 成功正文保持纯文本；无正文时只报告任务状态，不把状态说明写入结果历史。
function noReply(s: CodingAgentSubagentSnapshot): RuntimeToolResult {
	const { status } = s;
	const active = status === "queued" || status === "pending" || status === "running";
	const message = s.errorMessage?.trim();
	const error =
		status === "failed"
			? {
					code: s.errorCode,
					message: message && message !== "[object Object]" ? message : "No failure details available.",
				}
			: undefined;
	const text = active
		? `Subagent is ${status}. No reply yet. Completion will be reported automatically; do not poll.`
		: error
			? `Subagent failed${error.code ? ` (${error.code})` : ""}: ${error.message}`
			: `Subagent ${status} with no reply text.`;
	return {
		content: [{ type: "text", text }],
		details: {
			status,
			result_status: active ? "not_ready" : status === "completed" ? "empty" : "unavailable",
			result_count: 0,
			...(error ? { error } : {}),
		},
	};
}

function result(
	input: Static<typeof schema>,
	s: CodingAgentSubagentSnapshot,
	history: readonly string[],
): RuntimeToolResult {
	const round = input.round ?? "last";
	if (s.resultCount === undefined && round !== "last") throw new Error("HISTORY_INCOMPLETE");
	const offset = input.offset ?? 0;
	if (round === "all" && (offset || input.limit)) throw new Error("Choose one round for range reads");
	const bodies =
		s.resultCount === undefined && s.status === "completed" && s.finalText?.trim() ? [s.finalText] : history;
	if (s.resultCount !== undefined && bodies.length < s.resultCount) throw new Error("HISTORY_INCOMPLETE");
	if (typeof round === "number" && round > bodies.length) throw new Error("ROUND_OUT_OF_RANGE");
	if (!bodies.length) {
		if (offset) throw new Error("OFFSET_OUT_OF_RANGE");
		return noReply(s);
	}
	const selected = round === "all" ? bodies : [bodies[round === "last" ? bodies.length - 1 : round - 1]];
	const content = selected.map((body) => ({
		type: "text" as const,
		text: body.slice(offset, input.limit ? offset + input.limit : undefined),
	}));
	if (content.some((c) => !c.text)) throw new Error("OFFSET_OUT_OF_RANGE");
	if (content.reduce((n, c) => n + c.text.length, 0) > 16384)
		throw new Error(`RESULT_TOO_LARGE: choose round 1..${bodies.length} or offset and limit <= 16384`);
	return { content };
}
interface Options {
	managed: ManagedDispatch;
	coordinator: SubagentCoordinator<CodingAgentSubagentProfile>;
	persistence: CodingAgentSubagentStatePersistence;
	list(): readonly CodingAgentSubagentSnapshot[];
	accept(requests: CodingAgentWorkflowDispatchRequest[]): void;
}
export function createSubagentMaster(options: Options): RuntimeToolDefinition {
	const { managed, coordinator, persistence } = options;
	function capture() {
		try {
			return managed.catalog();
		} catch {
			// 损坏的配置只阻止新委派，查询、停止与读取历史仍可用。
			return undefined;
		}
	}
	function tool(bound?: ReturnType<typeof capture>, pinned = false): RuntimeToolDefinition {
		if (bound) coordinator.setMaxConcurrent(bound.limit, bound.maxQueued);
		const limits = bound
			? `Max concurrent: ${bound.limit}; max queued: ${bound.maxQueued}; batch: ${MAX_BATCH_SIZE}; FIFO; capacity reports live slots. `
			: "";
		return {
			name: "subagent_master",
			label: "subagent_master",
			description:
				`${limits}Optional private helpers. QUEUE_FULL rejects the entire batch. ` +
				"list_types discovers roles, capabilities and models. dispatch tasks [{type,summary,prompt,name?,model?,thinking_level?,scope?,todos?}] asynchronously; completion is reported automatically. Do not poll. list shows this session’s tasks and result counts. stop uses ids. append uses id,prompt, optional summary and mode queue (new round) or immediate (next safe point). " +
				"result uses id and round last (default), all, or a 1-based number. Returns only successful reply text; last remains available during or after unsuccessful follow-ups. With no replies, last/all report task status instead.",
			modelOrder: CODING_AGENT_MODEL_TOOL_ORDER.subagentStart,
			inputSchema: schema,
			bindForTurn: () => ({ tool: tool(capture(), true), release: () => undefined }),
			async execute({ input, toolCallId, signal }) {
				if (
					!Value.Check(schema, input) ||
					Object.keys(input).some(
						(k) => k !== "action" && k !== "description" && !fields[input.action].includes(k),
					)
				)
					throw new Error("Invalid subagent_master arguments");
				const { action, id, ids, tasks } = input;
				signal.throwIfAborted();
				const find = (key: string) => options.list().find((s) => s.id === key);
				if (action === "list") return json(options.list().map(summary));
				if (action === "stop" && ids)
					return json(
						[...new Set(ids)].map((key) => {
							const s = find(key);
							if (!s) return { id: key, error: "NOT_FOUND" };
							const terminal = ["completed", "interrupted", "failed"].includes(s.status);
							return { ...summary(coordinator.interrupt(key)), already_terminal: terminal };
						}),
					);
				if (action === "result" && id) {
					await persistence.flush();
					signal.throwIfAborted();
				}
				const target = id ? find(id) : undefined;
				if (id && !target) throw new Error("NOT_FOUND");
				if (action === "result" && target) {
					return result(input, target, persistence.readResults(target.id));
				}
				const snapshot = pinned ? bound : capture();
				if (!snapshot) throw new Error("SUBAGENT_CONFIG_UNAVAILABLE");
				if (!pinned) coordinator.setMaxConcurrent(snapshot.limit, snapshot.maxQueued);
				if (action === "capacity") {
					const capacity = coordinator.capacity();
					return json({
						max_concurrent: capacity.maxConcurrent,
						max_queued: capacity.maxQueued,
						active_count: capacity.activeCount,
						running_count: capacity.runningCount,
						pending_count: capacity.pendingCount,
						available_slots: capacity.availableSlots,
						queued_count: capacity.queuedCount,
						available_queue_slots: capacity.availableQueueSlots,
						max_batch_size: MAX_BATCH_SIZE,
						scheduling_policy: "fifo",
					});
				}
				if (action === "list_types") return json(managed.types(snapshot.roles));
				if (action === "dispatch" && tasks) {
					const assigned = await managed.dispatch(
						tasks,
						snapshot.roles,
						toolCallId,
						options.list(),
						(requests) => {
							signal.throwIfAborted();
							options.accept(requests);
						},
					);
					return json(assigned.map((key) => summary(find(key)!)));
				}
				if (action === "append" && target && input.prompt) {
					managed.require(target.id, target.agentType);
					if (!target.sessionFile && ["interrupted", "failed"].includes(target.status))
						throw new Error("NOT_RESUMABLE");
					const next = await coordinator.append(target.id, input.prompt, input.mode ?? "queue", input.summary);
					return json({
						...summary(find(target.id) ?? next),
						mode: next.queuedCount ? "queue" : (input.mode ?? "queue"),
					});
				}
				throw new Error(`Missing arguments for ${action}`);
			},
		};
	}
	return tool();
}
