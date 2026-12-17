import { createHash, randomUUID } from "node:crypto";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import {
	type Conversation,
	ConversationBusy,
	type ConversationId,
	defineDoc,
	defineDocFamily,
	type EntryId,
	type HarnessOptions,
	InboxDoc,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type TaskId,
	type Tx,
	type UserInput,
} from "@earendil-works/pi-durable";
import type { RuntimeTurnPrompt } from "@tengen/runtime-core";
import { isInputMetadata } from "./input.js";
import type { OperationKey } from "./operation.js";
import { type InputModes, unsupported } from "./ports.js";

export const owner = defineDoc<{
	sessionId: string;
	agentId: string;
	cwd: string;
	revision: string;
	createdAt: number;
	/** 仅记录会话选择。旧隔离库缺失此字段时使用受信宿主初始值。 */
	defaultModelKey?: string;
	forks?: { sessionId: string; path: string; id: ConversationId; at: number }[];
}>({
	kind: "tengen.owner",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ sessionId: "", agentId: "", cwd: "", revision: "", createdAt: 0 }),
	checkpointWhen: () => true,
});

export const controls = defineDoc<{
	paused: boolean;
	revision?: number;
	order?: number[];
	withdrawing?: number;
	clearing?: SubmissionId[];
	/** 仅保留待认领的物理身份。Pi 的终态会删除 memo，不能把 aborted 当作物理取消。 */
	operations?: OperationKey[];
	/** 早期隔离库只允许一个未决键，读取后归入同一集合。 */
	operation?: OperationKey;
	resumedFailure?: number;
	continuations?: Record<string, number>;
	compact?: { id: string; before: number[]; instructions?: string };
	barrier?: { task?: TaskId; previous: number };
	// 只记录合并进入同一 Run 的额外输入与首个 Submission 的关系。
	joined: Record<string, number>;
}>({
	kind: "tengen.inbox",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ paused: false, joined: {} }),
	checkpointWhen: () => true,
});

export const receipt = defineDocFamily<{ digest: string; id: number }, null>({
	kind: "tengen.receipt",
	version: 1,
	family: true,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ digest: "", id: 0 }),
	checkpointWhen: () => true,
});

export function canonical(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	return JSON.stringify(value);
}

export function prepare(request: RuntimeTurnPrompt, sessionId: string) {
	const messageId = request.messageId ?? randomUUID();
	if (
		typeof messageId !== "string" ||
		!messageId.trim() ||
		messageId.startsWith("pi:") ||
		typeof request.text !== "string"
	)
		throw new Error("Invalid Durable message");
	const input = Object.fromEntries(
		Object.entries({ ...request, sessionId, messageId }).filter(([, v]) => v !== undefined),
	);
	if (!isJsonValue(input)) throw new Error("Invalid Durable request data");
	const digest = createHash("sha256").update(canonical(input)).digest("hex");
	const key = `user:${messageId}`;
	const content: UserInput = [{ type: "text", text: request.text }, ...structuredClone(request.images ?? [])];
	const { attachments, context, promptRef, metadata } = request;
	const extra = Object.fromEntries(
		Object.entries({ attachments, context, promptRef, metadata }).filter(([, v]) => v !== undefined),
	);
	if (!isJsonValue(extra) || !isInputMetadata(extra)) throw new Error("Invalid Durable input metadata");
	return { key, digest, messageId, content, extra };
}

export async function admit(
	tx: Tx,
	root: Conversation,
	request: RuntimeTurnPrompt,
	input: ReturnType<typeof prepare>,
	mode: "prompt" | "queue" | "wait" | "replay",
	start: (id?: SubmissionId) => Promise<void>,
	product: boolean,
) {
	const { digest, key, content } = input;
	const prior = await tx.submissionByRequest(root.id, key);
	if (!prior && mode === "replay") return undefined;
	const record = await tx.doc(receipt, root.id, key, null);
	if (prior) {
		if (prior.type !== "input" || record.id !== prior.id || record.digest !== digest)
			throw new Error("Durable request conflict");
		return { id: prior.id, queued: prior.status === "queued", existing: true };
	}
	if (record.digest || record.id) throw new Error("Orphan Durable receipt");
	const { live, state, inbox } = await inspectInbox(tx, root.id);
	if (mode === "queue" && !live.run) return undefined;
	if (mode === "wait" && live.run) throw new ConversationBusy(root.id);
	if (!product && Object.keys(input.extra).some((k) => k !== "metadata"))
		unsupported("product context and file references");
	if (state.barrier && !state.compact) unsupported("admission during compaction");
	const queued = Boolean(live.run || state.paused || state.compact || inbox.items.length);
	if (queued && (request.modelKey || request.reasoning)) unsupported("queued model override");
	if (!live.run && state.operations?.length)
		throw new Error(`operation_unconfirmed:${state.operations[0].operationId}`);
	if (state.withdrawing || state.clearing) throw new Error("Withdrawal in progress");
	if (!queued && !product) await start();
	// 终态提交与显式 releaseInbox 之间的新输入不能抢先放置、沿用已释放的绑定。
	const defer = queued && !live.run && !state.paused;
	if (defer) state.paused = true;
	const id = await root.admit(tx, {
		type: "input",
		content,
		requestId: key,
		...(product && { entry: { kind: "tengen.user", data: input.extra } }),
		onAbort: "keep",
		whenBusy: mode === "wait" ? "reject" : (request.streamingBehavior ?? (mode === "queue" ? "followUp" : "reject")),
	});
	if (defer) state.paused = false;
	if (!queued && product) await start(id);
	if (inbox.items.some((item) => item.id === id)) state.revision = (state.revision ?? 0) + 1;
	record.digest = digest;
	record.id = id;
	return { id, queued: inbox.items.some((item) => item.id === id), existing: false };
}

export async function committedOperation(tx: Tx, key: OperationKey) {
	const task = await tx.task(Number(key.taskId) as TaskId);
	if (task?.state.status !== "terminal" || task.state.outcome.status !== "completed") return false;
	const result = task.state.outcome.result;
	if (!result || typeof result !== "object" || Array.isArray(result) || typeof result.entryId !== "number")
		return false;
	const entry = await tx.entry(result.entryId as EntryId);
	const message = entry?.model?.[0];
	if (entry?.byTaskId !== task.id || message?.role !== "toolResult" || message.toolCallId !== key.callId) return false;
	const details = message.details;
	return (
		!!details &&
		typeof details === "object" &&
		"operationId" in details &&
		details.operationId === key.operationId &&
		"digest" in details &&
		details.digest === key.digest
	);
}

export async function inspectInbox(tx: Tx, id: ConversationId) {
	const state = await tx.doc(controls, id);
	const live = await tx.doc(LiveDoc, id);
	const inbox = await tx.doc(InboxDoc, id);
	if (state.operation) {
		if (state.operations) throw new Error("Conflicting operation references");
		state.operations = [state.operation];
		delete state.operation;
	}
	if (!live.run && state.operations?.length) {
		const remaining: OperationKey[] = [];
		for (const key of state.operations) if (!(await committedOperation(tx, key))) remaining.push({ ...key });
		if (remaining.length) {
			state.operations = remaining;
			state.paused = true;
		} else delete state.operations;
	}
	if (
		!live.run &&
		live.runFailure &&
		state.resumedFailure !== live.runFailure.taskId &&
		(state.compact || inbox.items.some((item) => item.mode !== "write"))
	)
		state.paused = true;
	return { state, live, inbox };
}

export function orderItems<T extends { id: number }>(items: readonly T[], order?: readonly number[]) {
	const ranks = new Map(order?.map((id, i) => [id, i]));
	return [...items].sort((a, b) => (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size));
}
export type Intent = { run?: number; stop?: boolean; priorities?: SubmissionId[]; continuation?: string };

export function policy(
	modes: InputModes,
	intent: () => Intent | undefined,
	activeConversation: ConversationId = ROOT_CONVERSATION_ID,
): NonNullable<HarnessOptions["inboxPolicy"]> {
	return async ({ phase, conversationId, runId, items }, docs) => {
		if (conversationId !== activeConversation) return undefined;
		const state = await docs.doc(controls, conversationId);
		const current = intent();
		const active = current?.run === runId ? current : undefined;
		if (runId && active?.stop) {
			state.paused = state.paused || !!state.compact || items.length > 0 || phase === "settle";
			return "stop";
		}
		// Pi 仅在最终边界无用户项且没有停止时追加 onYield 输入。摘要键和该 Entry 同事务。
		if (phase === "final" && runId && active?.continuation && !items.length) {
			state.continuations ??= {};
			state.continuations[active.continuation] = runId;
		}
		// 下一轮由宿主在旧绑定已释放后原位放置，不能在 final 内沿用旧模型。
		if (
			state.paused ||
			state.withdrawing ||
			state.clearing ||
			state.barrier ||
			(phase !== "idle" && phase !== "request")
		)
			return [];
		const candidates = orderItems(items, state.order).filter(
			(item) => !state.compact || state.compact.before.includes(item.id),
		);
		const selectedIds = active?.priorities ?? [];
		const priorities = orderItems(
			candidates.filter((item) => selectedIds.includes(item.id)),
			selectedIds,
		);
		const eligible = priorities.length
			? priorities
			: candidates.filter((item) => phase === "idle" || item.mode === "steer");
		const selected = eligible.slice(
			0,
			(phase === "idle" ? modes.followUp : modes.steering) === "all" ? undefined : 1,
		);
		if (selected.length) {
			state.revision = (state.revision ?? 0) + 1;
			if (state.order) state.order = state.order.filter((id) => !selected.some((item) => item.id === id));
		}
		const leader = runId ?? selected[0]?.id;
		for (const { id } of selected) if (id !== leader) state.joined[String(id)] = leader;
		return selected.map((item) => item.id);
	};
}
