import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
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
import { preflightChildren } from "./children/index.js";
import { verifyForks } from "./fork.js";
import type { DurableHostBinding } from "./ports.js";
import { ProductTurn, turnBinding } from "./product.js";
import { Projection, submissions, turn } from "./projection.js";
import { verifyOperation } from "./verify-batch.js";

// 可写 Harness.open 会恢复 running Task；先核实原始记录，而非从 LiveDoc 推断没有外部效果。
export async function preflight(storage: Storage, binding: DurableHostBinding, branchPath?: string) {
	const { forks, selected, at } = await verifyForks(storage, binding.sessionId, branchPath);
	if (branchPath && (binding.children || binding.operations))
		throw new Error("Fork requires independent resource bindings");
	const background = new Set<TaskId>();
	const children = await preflightChildren(storage, binding.children, forks, background);
	const live: TaskId[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await storage.scanTasks({}, 128, cursor, ctx);
		for (const task of page.items) {
			if (
				!children.has(task.conversationId) &&
				!forks.has(task.conversationId) &&
				task.conversationId !== ROOT_CONVERSATION_ID
			)
				throw new Error("Unbound Durable conversation family");
			if (task.state.status !== "terminal" && !background.has(task.id)) live.push(task.id);
		}
		cursor = page.next;
	} while (cursor);
	const records = await submissions(storage, selected, at);
	const placed = records.filter((s) => s.status === "placed");
	if (!live.length && placed.length) throw new Error("Unverified Durable submission");
	if (!live.length) return { records, selected };
	if (branchPath) throw new Error("Unverified Durable fork operation");
	const stored = await storage.findDocument(
		{ kind: "tengen.owner", scope: { kind: "conversation", conversationId: ROOT_CONVERSATION_ID } },
		"current",
		ctx,
	);
	const identity = stored && (await storage.document(stored.id, "current", ctx))?.value;
	if (
		!identity ||
		identity.sessionId !== binding.sessionId ||
		identity.cwd !== binding.cwd ||
		identity.agentId !== binding.agentId ||
		identity.revision !== binding.revision
	)
		throw new Error("Durable binding mismatch");
	const { generation, parked, projections } = await verifyOperation(storage, binding, live);
	if (!placed.length || placed.some((s) => s.type !== "continue" && (s.type !== "input" || !s.entry)))
		throw new Error("Unverified Durable submission");
	placed.sort((a, b) => (a.entry ?? 0) - (b.entry ?? 0));
	const id = placed[0].id;
	const saved = await storage.findDocument(
		{ kind: turnBinding.definition.kind, scope: { kind: "conversation", conversationId: ROOT_CONVERSATION_ID } },
		"current",
		ctx,
	);
	const ref = saved && (await storage.document(saved.id, "current", ctx))?.value;
	let product: ProductTurn | undefined;
	if (binding.product || ref || projections.length) {
		if (
			!binding.product?.restore ||
			!ref ||
			typeof ref.model !== "string" ||
			typeof ref.snapshot !== "string" ||
			typeof ref.policy !== "string" ||
			ref.turnId !== turn(id)
		)
			throw new Error("Original product binding unavailable");
		const lease = await binding.product
			.restore({ snapshot: ref.snapshot, model: ref.model, policy: ref.policy, turnId: turn(id) })
			.catch(() => {
				throw new Error("Original product binding unavailable");
			});
		product = new ProductTurn(lease, binding.sessionId, binding.operations);
		try {
			product.check();
			const expected = product.reference(binding.revision, turn(id));
			if (expected.snapshot !== ref.snapshot || expected.model !== ref.model || expected.policy !== ref.policy)
				throw new Error("Original product binding mismatch");
			// 先复原整批结果门，再允许 Harness 打开。缺失时保留原等待，不写入失败 Entry。
			for (const { taskId, name, callId } of projections) {
				const post = lease.restoreOperation?.(name, callId);
				if (!post) throw new Error("Original product binding unavailable");
				product.deferred.set(taskId, post);
			}
		} catch (error) {
			await product.release();
			throw error;
		}
	}
	return { records, selected, recover: { id, generation, product, parked } };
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
	const projection = new Projection({ sessionId, agentId, cwd, createdAt }, window, root.id);
	await projection.restore(root, records, state.joined);
	return projection;
}

export async function verifyRecovery(
	root: Conversation,
	records: SubmissionRecord[],
	recover?: { id: number; generation: TaskId },
) {
	await root.commit(async (tx) => {
		const { live, state, inbox } = await inspectInbox(tx, root.id);
		if (recover) {
			if (
				live.run?.taskId !== recover.generation ||
				live.run.inputs.length !== records.filter((r) => r.status === "placed").length ||
				live.run.inputs.some(
					(id) =>
						!records.some((r) => r.id === id && r.status === "placed") ||
						(id !== recover.id && state.joined[String(id)] !== recover.id),
				) ||
				live.run.inputs[0] !== recover.id ||
				state.barrier ||
				live.compactions?.length ||
				live.nestedTools?.length
			)
				throw new Error("Unverified Durable operation owner");
		} else if (live.run || live.tools?.length || live.compactions?.length || live.nestedTools?.length)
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
		if (pending.length || state.compact || state.withdrawing) state.paused = true;
		delete state.withdrawing;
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
	if (state.compact) {
		delete state.compact;
		state.revision = (state.revision ?? 0) + 1;
	}
}
