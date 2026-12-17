import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type Cursor,
	type EntryId,
	GenerationTask,
	ROOT_CONVERSATION_ID,
	type Storage,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-durable";
import { check, type DurableChildPolicy, grantOf, isRound, master, proof, type Round, taskName } from "./contracts.js";
import { requestId } from "./round.js";

function invalid(): never {
	throw new Error("Unverified Durable child link or receipt");
}
function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
async function parentTool(storage: Storage, id: TaskId, entryId: EntryId, callId: string) {
	const tool = await storage.task(id, ctx);
	const input = tool?.input;
	if (
		tool?.kind !== ToolTask.definition.name ||
		tool.conversationId !== ROOT_CONVERSATION_ID ||
		tool.state.status !== "terminal" ||
		tool.state.outcome.status !== "completed" ||
		!object(input) ||
		input.kind !== "model" ||
		typeof input.assistant !== "number"
	)
		invalid();
	const assistant = (await storage.entry(ROOT_CONVERSATION_ID, input.assistant as EntryId, ctx))?.entry.model?.[0];
	if (
		assistant?.role !== "assistant" ||
		!assistant.content.some((part) => part.type === "toolCall" && part.name === master && part.id === input.callId)
	)
		invalid();
	const result = tool.state.outcome.result;
	if (!object(result) || result.kind !== "model" || result.entryId !== entryId || input.callId !== callId) invalid();
}

async function receipts(storage: Storage, child: ConversationId, history: Round[]) {
	const remaining = new Set(
		history
			.filter((r) => r.state.outcome?.status === "completed" || r.state.checkpoint?.phase === "receipt")
			.map((r) => r.id),
	);
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanSubmissions({ conversationId: child }, 128, cursor, ctx);
		for (const record of page.items) {
			const round = history.find((r) => r.id === record.notify?.taskId);
			if (
				!round ||
				record.requestId !== requestId(round.id) ||
				record.notify?.key !== "child-settled" ||
				record.type !== "input" ||
				(record.status !== "done" && record.status !== "unanswered")
			)
				invalid();
			if (round.state.status !== "terminal") {
				const checkpoint = round.state.checkpoint;
				if (
					checkpoint?.phase !== "receipt" ||
					checkpoint.child !== child ||
					checkpoint.submission !== record.id ||
					!remaining.delete(round.id)
				)
					invalid();
			} else if (round.state.outcome.status === "completed") {
				if (record.status !== "done" || record.id !== round.state.outcome.result || !remaining.delete(round.id))
					invalid();
			}
			if (record.status !== "done") continue;
			const answer = (await storage.entry(child, record.answer, ctx))?.entry;
			const generation = answer?.byTaskId && (await storage.task(answer.byTaskId, ctx));
			if (
				answer?.model?.[0]?.role !== "assistant" ||
				generation?.kind !== GenerationTask.definition.name ||
				generation.conversationId !== child ||
				generation.state.status !== "terminal" ||
				generation.state.outcome.status !== "completed"
			)
				invalid();
		}
		cursor = page.next;
	} while (cursor);
	if (remaining.size) invalid();
}

/** 仅恢复已验证的后台排队或待认领终态；不能把在途模型、工具或父调用当成可重放。 */
export async function preflightChildren(
	storage: Storage,
	policy?: DurableChildPolicy,
	forks?: ReadonlySet<ConversationId>,
	background?: Set<TaskId>,
): Promise<Set<ConversationId>> {
	const children = new Set<ConversationId>();
	const groups = new Map<TaskId, { child: ConversationId; history: Round[] }>();
	let cursor: Cursor | undefined;
	let root = false;
	do {
		const page = await storage.scanConversations({}, 128, cursor, ctx);
		for (const row of page.items) {
			if (forks?.has(row.id)) continue;
			if (row.id === ROOT_CONVERSATION_ID && !row.parent && !row.owner) {
				root = true;
				continue;
			}
			if (row.parent || row.owner?.conversationId !== ROOT_CONVERSATION_ID || groups.has(row.owner.taskId))
				invalid();
			children.add(row.id);
			groups.set(row.owner.taskId, { child: row.id, history: [] });
		}
		cursor = page.next;
	} while (cursor);
	if (!root) invalid();
	const seen = new Set<TaskId>();
	const approved = new Set<TaskId>();
	const parents = new Map<TaskId, string[]>();
	do {
		const page = await storage.scanTasks({ kind: taskName, order: "ascending" }, 128, cursor, ctx);
		for (const task of page.items) {
			if (!isRound(task) || !policy || task.input.revision !== policy.revision) invalid();
			const { origin, parent } = task.input;
			const group = groups.get(origin ?? task.id);
			if (!group) invalid();
			const { child, history } = group;
			const initial = history[0];
			if (
				origin !== initial?.id ||
				(task.input.after !== undefined && task.input.after !== history.at(-1)?.id) ||
				(initial &&
					(!isDeepStrictEqual(grantOf(task.input), grantOf(initial.input)) ||
						initial.input.name !== task.input.name ||
						initial.input.parent === parent))
			)
				invalid();
			if (task.state.status !== "terminal") {
				const checkpoint = task.state.checkpoint;
				if (
					!background ||
					!check(policy, task.input) ||
					!checkpoint ||
					task.abortRequested ||
					(checkpoint.phase !== "admit" && checkpoint.child !== child)
				)
					invalid();
				if (task.state.status === "sleeping" && checkpoint.phase !== "receipt") invalid();
				if (
					task.state.status === "waiting" &&
					// waiting 可短暂指向已终态前驱。只承认本族中已扫描的先前轮，不允许挂到无关 Task。
					(checkpoint.phase !== "admit" || !task.state.on.length || task.state.on.some((id) => !seen.has(id)))
				)
					invalid();
				approved.add(task.id);
			}
			seen.add(task.id);
			const proofs = parents.get(parent) ?? [];
			proofs.push(proof(task.input, child, task.id));
			parents.set(parent, proofs);
			history.push({ ...task, child });
		}
		cursor = page.next;
	} while (cursor);
	// 即使整条子链（Task 和 Conversation）同时丢失，也不能将成功派发的父 Entry 当作未派发。
	if (policy || parents.size)
		do {
			const page = await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 128, cursor, ctx);
			for (const entry of page.items) {
				const value = entry.model?.[0];
				if (
					value?.role !== "toolResult" ||
					value.toolName !== master ||
					!object(value.details) ||
					!("children" in value.details)
				)
					continue;
				if (
					!entry.byTaskId ||
					value.isError ||
					!parents.has(entry.byTaskId) ||
					!isDeepStrictEqual(parents.get(entry.byTaskId), value.details.children)
				)
					invalid();
				await parentTool(storage, entry.byTaskId, entry.id, value.toolCallId);
				parents.delete(entry.byTaskId);
			}
			cursor = page.next;
		} while (cursor);
	if (parents.size) invalid();
	for (const { child, history } of groups.values()) {
		if (!history.length) invalid();
		await receipts(storage, child, history);
		const live = ["pending", "running", "waiting", "sleeping", "completing"] as const;
		for (const status of live)
			if ((await storage.scanTasks({ conversationId: child, status }, 1, undefined, ctx)).items.length) invalid();
	}
	for (const id of approved) background?.add(id);
	return children;
}
