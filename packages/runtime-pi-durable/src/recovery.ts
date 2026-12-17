import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	CompactionEntry,
	CompactionTask,
	type Conversation,
	type Cursor,
	type Harness,
	ROOT_CONVERSATION_ID,
	type Storage,
	type SubmissionRecord,
	type Tx,
} from "@earendil-works/pi-durable";
import { controls, inspectInbox, owner, receipt } from "./admission.js";
import type { DurableHostBinding } from "./ports.js";
import { Projection, submissions } from "./projection.js";

// 可写 Harness.open 会恢复 running Task；先核实原始记录，而非从 LiveDoc 推断没有外部效果。
export async function preflight(storage: Storage) {
	const family = await storage.scanConversations({}, 2, undefined, ctx);
	if (family.next || family.items.length !== 1 || family.items[0].id !== ROOT_CONVERSATION_ID)
		throw new Error("Unbound Durable conversation family");
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanTasks({}, 128, cursor, ctx);
		if (page.items.some((task) => task.conversationId !== ROOT_CONVERSATION_ID || task.state.status !== "terminal")) {
			throw new Error("Unverified Durable operation: recovery blocked");
		}
		cursor = page.next;
	} while (cursor);
	const records = await submissions(storage);
	if (records.some((record) => record.status === "placed" || record.conversationId !== ROOT_CONVERSATION_ID))
		throw new Error("Unverified Durable submission");
	return records;
}

export async function restoreProjection(
	harness: Harness,
	root: Conversation,
	records: SubmissionRecord[],
	sessionId: string,
	binding?: DurableHostBinding,
	window: () => number = () => 0,
) {
	const identity = await harness.snapshot(owner, root.id, ctx);
	const state = await harness.snapshot(controls, root.id, ctx);
	if (
		!identity ||
		!state ||
		identity.sessionId !== sessionId ||
		!identity.createdAt ||
		(binding &&
			(binding.agentId !== identity.agentId ||
				binding.cwd !== identity.cwd ||
				binding.revision !== identity.revision))
	) {
		throw new Error("Durable binding mismatch");
	}
	const { agentId, cwd, createdAt } = identity;
	const projection = new Projection({ sessionId, agentId, cwd, createdAt }, window);
	await projection.restore(root, records, state.joined);
	return projection;
}

export async function verifyRecovery(root: Conversation, records: SubmissionRecord[]) {
	await root.commit(async (tx) => {
		const { live, state, inbox } = await inspectInbox(tx, root.id);
		if (live.run || live.tools?.length || live.compactions?.length || live.nestedTools?.length)
			throw new Error("Durable live operation unresolved");
		const pending = records.filter((s) => s.status === "queued");
		if (pending.length !== inbox.items.length) throw new Error("Durable queue mismatch");
		for (const item of inbox.items) {
			const record = pending.find((s) => s.id === item.id);
			if (item.mode === "write" || record?.type !== "input" || !record.requestId?.startsWith("user:"))
				throw new Error("Unknown queued operation");
			const proof = await tx.doc(receipt, root.id, record.requestId, null);
			if (proof.id !== item.id || !proof.digest) throw new Error("Missing Durable fingerprint");
		}
		if (state.barrier) await reconcileBarrier(tx, root);
		// 重开不自动执行待消费的用户效果。仅显式 resumeQueue 可以解除冻结。
		if (pending.length) state.paused = true;
	}, ctx);
}

export async function reconcileBarrier(tx: Tx, root: Conversation) {
	const state = await tx.doc(controls, root.id);
	const barrier = state.barrier;
	if (!barrier) throw new Error("Missing compaction barrier");
	const recent = await tx.scanTasks(
		{ conversationId: root.id, kind: CompactionTask.definition.name, order: "descending" },
		2,
	);
	const tasks = recent.items.filter((task) => task.id > barrier.previous);
	const task = tasks[0];
	if (
		tasks.length !== 1 ||
		task.owner !== undefined ||
		task.state.status !== "terminal" ||
		(barrier.task !== undefined && task.id !== barrier.task)
	)
		throw new Error("Unverified compaction task");
	const result = task.state.outcome;
	if (result.status === "completed") {
		const write = await tx.submissionByRequest(root.id, `compaction:${task.id}`);
		const data = result.result;
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid compaction receipt");
		if (write || data.submissionId !== undefined) {
			if (
				!write ||
				write.id !== data.submissionId ||
				write.status !== "done" ||
				write.type !== "write" ||
				!(await tx.entry(CompactionEntry, write.entry))
			)
				throw new Error("Unverified compaction write");
		}
	}
	delete state.barrier;
}
