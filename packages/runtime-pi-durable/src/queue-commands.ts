import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { RuntimeSessionQueueCommands } from "@tengen/runtime-core";
import { inspectInbox } from "./admission.js";
import { createControl, type DurableControl } from "./queue-control.js";
import type { DurableSession } from "./session.js";

/** abortSubmission 自带事务，原子冻结目标集合，重开只能继续撤回原 ID，不能重复消费。 */
export async function finishClear(session: DurableSession, revision?: number) {
	const { root, harness } = session;
	const ids = await root.commit(async (tx) => {
		const { state, inbox } = await inspectInbox(tx, root.id);
		if (revision !== undefined) {
			if (state.clearing || state.withdrawing || state.barrier || revision !== (state.revision ?? 0))
				throw new Error("Stale or busy Durable queue");
			state.revision = revision + 1;
			state.clearing = inbox.items.filter((i) => i.mode !== "write").map((i) => i.id);
			state.paused = true;
		} else if (!state.clearing) return;
		const targets = [...state.clearing];
		for (const id of targets) {
			const record = await tx.submission(id);
			if (
				!record ||
				record.conversationId !== root.id ||
				record.type !== "input" ||
				(record.status !== "queued" && !(record.status === "unanswered" && record.reason === "aborted"))
			)
				throw new Error("Unverified Durable clear target");
		}
		return targets;
	}, ctx);
	if (!ids) return;
	for (const id of ids) {
		const status = await harness.abortSubmission(id, ctx, root.id);
		if (status !== "aborted" && status !== "settled") throw new Error("Durable queue clear not confirmed");
	}
	await root.commit(async (tx) => {
		const { state, inbox, live } = await inspectInbox(tx, root.id);
		if (
			!state.clearing ||
			state.clearing.length !== ids.length ||
			state.clearing.some((id, i) => ids[i] !== id) ||
			inbox.items.some((i) => ids.includes(i.id))
		)
			throw new Error("Lost Durable queue clear");
		for (const id of ids) {
			const record = await tx.submission(id);
			if (record?.status !== "unanswered" || record.reason !== "aborted")
				throw new Error("Durable queue clear not confirmed");
		}
		delete state.clearing;
		delete state.compact;
		delete state.order;
		state.paused = !live.run && !!state.operations?.length;
		state.revision = (state.revision ?? 0) + 1;
	}, ctx);
}

export function queueCommands(session: DurableSession, control: DurableControl): RuntimeSessionQueueCommands {
	const { queue } = session;
	const view = (expected: number) => {
		session.assertOpen();
		if (queue.revision !== expected) throw new Error("Stale Durable queue revision");
		return queue.readQueueState().entries;
	};
	return {
		async removeQueued(id, revision = queue.revision) {
			if (!view(revision).some((item) => item.id === id)) return false;
			await control.change(revision, { kind: "recall", id });
			return true;
		},
		async recallQueued(id, revision = queue.revision) {
			if (!view(revision).some((item) => item.id === id && item.kind !== "context_compaction")) return null;
			const input = await control.change(revision, { kind: "recall", id });
			if (!input) return null;
			const { text, messageId, attachments, images, context, promptRef } = input;
			return { id, text, messageId, attachments, images, context, promptRef };
		},
		async reorderQueuedFollowUps(ids, revision = queue.revision) {
			const entries = view(revision);
			const pending = new Set(entries.filter((i) => i.behavior === "followUp").map((i) => i.id));
			const ordered = [...ids.filter((id) => pending.delete(id)), ...pending];
			let index = 0;
			await control.change(revision, {
				kind: "order",
				ids: entries.map((i) => (i.behavior === "steer" ? i.id : ordered[index++])),
			});
		},
		async enqueueContextCompaction(request, revision = queue.revision) {
			const entries = view(revision);
			const current = entries.find((i) => i.kind === "context_compaction");
			if (current) return { status: "queued", id: current.id, pendingCount: entries.length };
			const id = `compact:${crypto.randomUUID()}` as const;
			await createControl(session, id).change(revision, {
				kind: "compact",
				instructions: request?.customInstructions,
			});
			return { status: "queued", id, pendingCount: entries.length + 1 };
		},
		async clear(revision = queue.revision) {
			const entries = view(revision);
			const steering = entries.filter((i) => i.behavior === "steer").map((i) => i.displayText);
			const followUp = entries
				.filter((i) => i.behavior === "followUp")
				.map((i) => (i.kind === "context_compaction" ? "context.compact" : i.displayText));
			await finishClear(session, revision);
			queue.changed();
			return { steering, followUp };
		},
	};
}
