import { AssistantEntry, type ToolExecutionResult, type Tx } from "@earendil-works/pi-durable";
import { type DurableChildPolicy, key, type Request, type Round } from "./contracts.js";
import { requestId } from "./round.js";

export function json(value: unknown, isError = false): ToolExecutionResult {
	return { output: [{ type: "text", text: JSON.stringify(value) }], isError };
}

function status({ state }: Round) {
	if (state.status !== "terminal") return state.checkpoint?.phase === "admit" ? "queued" : "running";
	return state.outcome.status === "completed"
		? "completed"
		: state.outcome.status === "aborted"
			? "interrupted"
			: "failed";
}

export async function view(tx: Tx, history: Round[]) {
	const latest = history.at(-1);
	if (!latest) throw new Error("Missing child");
	const { child } = latest;
	const { type, summary, name, model, thinking_level } = latest.input;
	const bodies: string[] = [];
	const answers = new Set<number>();
	let current: string | undefined;
	let merged = false;
	for (const round of history) {
		if (round.state.status !== "terminal" || round.state.outcome.status !== "completed") continue;
		const record = await tx.submissionByRequest(child, requestId(round.id));
		if (record?.type !== "input" || record.status !== "done" || record.id !== round.state.outcome.result)
			throw new Error("Missing child receipt");
		// 同一请求检查点合入的即时补充共享 answer，不能重复编号。
		if (answers.has(record.answer)) {
			if (round.id === latest.id) merged = true;
			continue;
		}
		answers.add(record.answer);
		const entry = await tx.entry(AssistantEntry, record.answer);
		const reply = entry?.model?.[0];
		if (entry?.conversationId !== child || reply?.role !== "assistant") throw new Error("Invalid child answer");
		const body = reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		if (body.trim()) {
			bodies.push(body);
			if (round.id === latest.id) current = body;
		}
	}
	return {
		id: key(child),
		type,
		name,
		summary,
		model,
		thinking_level,
		status: status(latest),
		result_count: bodies.length,
		queued_count: history.filter((r) => status(r) === "queued").length,
		bodies,
		current,
		merged,
	};
}

export function result(args: Request, { status, bodies }: Awaited<ReturnType<typeof view>>): ToolExecutionResult {
	const { round = "last", offset = 0, limit } = args;
	if (round === "all" && (offset || limit)) return json("INVALID_RANGE", true);
	if (typeof round === "number" && round > bodies.length) return json("ROUND_OUT_OF_RANGE", true);
	if (!bodies.length) {
		if (offset) return json("OFFSET_OUT_OF_RANGE", true);
		const result_status =
			status === "running" || status === "queued" ? "not_ready" : status === "completed" ? "empty" : "unavailable";
		const details = { result_status, status, result_count: 0 };
		return { ...json(details), details };
	}
	const selected = round === "all" ? bodies : [bodies[round === "last" ? bodies.length - 1 : round - 1]];
	const output = selected.map((body) => ({
		type: "text" as const,
		text: body.slice(offset, limit && offset + limit),
	}));
	if (output.some((part) => !part.text)) return json("OFFSET_OUT_OF_RANGE", true);
	if (output.reduce((n, part) => n + part.text.length, 0) > 16384) return json("RESULT_TOO_LARGE", true);
	return { output };
}

export function limits(policy: DurableChildPolicy, records: Round[]) {
	const live = records.filter((r) => r.state.status !== "terminal");
	const running = new Set(live.filter((r) => status(r) === "running").map((r) => r.child)).size;
	const active = Math.max(running, Math.min(policy.maxConcurrent, new Set(live.map((r) => r.child)).size));
	const queued = live.length - active;
	return {
		max_concurrent: policy.maxConcurrent,
		max_queued: policy.maxQueued,
		max_batch_size: 8,
		active_count: active,
		running_count: running,
		queued_count: queued,
		pending_count: active - running,
		available_slots: Math.max(0, policy.maxConcurrent - active),
		available_queue_slots: Math.max(0, policy.maxQueued - queued),
		scheduling_policy: "fifo",
	};
}
