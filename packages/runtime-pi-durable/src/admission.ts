import { createHash, randomUUID } from "node:crypto";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import {
	type Conversation,
	ConversationBusy,
	type ConversationId,
	defineDoc,
	defineDocFamily,
	type HarnessOptions,
	InboxDoc,
	LiveDoc,
	type SubmissionId,
	type TaskId,
	type Tx,
	type UserInput,
} from "@earendil-works/pi-durable";
import type { RuntimeTurnPrompt } from "@tengen/runtime-core";
import { type InputModes, unsupported } from "./ports.js";

export const owner = defineDoc<{
	sessionId: string;
	agentId: string;
	cwd: string;
	revision: string;
	createdAt: number;
	/** 仅记录会话选择。旧隔离库缺失此字段时使用受信宿主初始值。 */
	defaultModelKey?: string;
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

function canonical(value: JsonValue): string {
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
	return { key, digest, messageId, content };
}

export async function admit(
	tx: Tx,
	root: Conversation,
	request: RuntimeTurnPrompt,
	input: ReturnType<typeof prepare>,
	mode: "prompt" | "queue" | "wait" | "replay",
	start: () => Promise<void>,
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
	if (request.context?.length || request.promptRef || request.attachments?.length)
		unsupported("product context and file references");
	if (state.barrier) unsupported("admission during compaction");
	const queued = Boolean(live.run || state.paused || inbox.items.length);
	if (queued && (request.modelKey || request.reasoning)) unsupported("queued model override");
	if (!live.run && !state.paused) await start();
	const id = await root.admit(tx, {
		type: "input",
		content,
		requestId: key,
		onAbort: "keep",
		whenBusy: mode === "wait" ? "reject" : (request.streamingBehavior ?? (mode === "queue" ? "followUp" : "reject")),
	});
	record.digest = digest;
	record.id = id;
	return { id, queued: inbox.items.some((item) => item.id === id), existing: false };
}

export async function inspectInbox(tx: Tx, id: ConversationId) {
	const state = await tx.doc(controls, id);
	const live = await tx.doc(LiveDoc, id);
	const inbox = await tx.doc(InboxDoc, id);
	if (!live.run && live.runFailure && inbox.items.some((item) => item.mode !== "write")) state.paused = true;
	return { state, live, inbox };
}

export type Intent = { run?: number; stop?: boolean; priority?: SubmissionId };

export function policy(
	modes: InputModes,
	intent: () => Intent | undefined,
): NonNullable<HarnessOptions["inboxPolicy"]> {
	return async ({ phase, conversationId, runId, items }, docs) => {
		const state = await docs.doc(controls, conversationId);
		const current = intent();
		const active = current?.run === runId ? current : undefined;
		if (runId && active?.stop) {
			state.paused = items.length > 0 || phase === "settle";
			return "stop";
		}
		// 下一轮由宿主在旧绑定已释放后原位放置，不能在 final 内沿用旧模型。
		if (state.paused || state.barrier || (phase !== "idle" && phase !== "request")) return [];
		const priority = items.find((item) => item.id === active?.priority);
		const eligible = priority ? [priority] : items.filter((item) => phase === "idle" || item.mode === "steer");
		const selected = eligible.slice(
			0,
			(phase === "idle" ? modes.followUp : modes.steering) === "all" ? undefined : 1,
		);
		const leader = runId ?? selected[0]?.id;
		for (const { id } of selected) if (id !== leader) state.joined[String(id)] = leader;
		return selected.map((item) => item.id);
	};
}
