import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { RuntimeTurnPrompt } from "@tengen/runtime-core";
import { inspectInbox, orderItems } from "./admission.js";
import { restoreInput } from "./input.js";
import type { Receipt } from "./operation.js";
import type { DurableSession } from "./session.js";

export type DurableQueueChange =
	| { kind: "pause" }
	| { kind: "recall"; id: string }
	| { kind: "order"; ids: readonly string[] }
	| { kind: "compact"; instructions?: string };

/** 同步 Kernel 端口无法确认落盘。仅隔离组合根持有这些异步命令，不把 Harness 交给调用者。 */
export interface DurableControl {
	read(): { revision: number; ids: string[] };
	change(revision: number, change: DurableQueueChange): Promise<RuntimeTurnPrompt | undefined>;
	forceStop(turnId: string): Promise<boolean>;
	/** 中断的工具不可回写。先展示原 Host 结果，再凭原 ID 和终态显式确认。 */
	reconcile(acknowledge?: Pick<Receipt, "operationId" | "status">): Promise<Receipt | undefined>;
}

export function createControl(session: DurableSession, compactId?: string): DurableControl {
	const { root, queue, harness } = session;
	return {
		read: () => ({ revision: queue.revision, ids: queue.readQueueState().entries.map((e) => e.id) }),
		async reconcile(acknowledge) {
			session.assertOpen();
			const key = await root.commit(async (tx) => {
				const { live, state } = await inspectInbox(tx, root.id);
				if (live.run) throw new Error("Durable session busy");
				const first = state.operations?.[0];
				return first && { ...first };
			}, ctx);
			if (!key) return;
			const operations = session.binding.operations;
			if (!operations) throw new Error("Missing original operation binding");
			const result = await operations.get(key);
			if (result.operationId !== key.operationId) throw new Error("Operation identity mismatch");
			if (acknowledge) {
				if (
					acknowledge.operationId !== key.operationId ||
					acknowledge.status !== result.status ||
					!["succeeded", "failed", "cancelled"].includes(result.status)
				)
					throw new Error("Unverified operation outcome");
				await root.commit(async (tx) => {
					session.assertOpen();
					const { live, state } = await inspectInbox(tx, root.id);
					if (live.run || state.operations?.[0]?.operationId !== key.operationId)
						throw new Error("Stale operation confirmation");
					state.operations.shift();
					if (!state.operations.length) delete state.operations;
					await tx.appendEntry(root.id, { kind: "tengen.reconciled", data: key.operationId });
				}, ctx);
			}
			return result;
		},
		async forceStop(id) {
			session.assertOpen();
			const task = await root.commit(async (tx) => {
				const { live } = await inspectInbox(tx, root.id);
				if (id !== session.readActiveTurnId() || !queue.intent?.stop) return;
				return live.run?.taskId;
			}, ctx);
			if (!task) return false;
			await harness.abortTask(task, ctx);
			return true;
		},
		async change(expected, change) {
			session.assertOpen();
			const command = structuredClone(change);
			const recall = await root.commit(async (tx) => {
				session.assertOpen();
				const { state, inbox } = await inspectInbox(tx, root.id);
				if (expected !== (state.revision ?? 0) || state.withdrawing || state.clearing)
					throw new Error("Stale Durable queue revision");
				const users = orderItems(
					inbox.items.filter((item) => item.mode !== "write"),
					state.order,
				);
				state.revision = expected + 1;
				switch (command.kind) {
					case "pause":
						state.paused = true;
						break;
					case "compact": {
						if (state.compact || state.barrier) throw new Error("Compaction already queued");
						state.compact = {
							id: compactId ?? `compact:${randomUUID()}`,
							before: users.map((i) => i.id),
							...(command.instructions && { instructions: command.instructions }),
						};
						break;
					}
					case "order": {
						const ids = command.ids;
						const barrier = state.compact;
						const cut = barrier ? ids.indexOf(barrier.id) : ids.length;
						if (
							cut < 0 ||
							ids.length !== users.length + Number(Boolean(barrier)) ||
							new Set(ids).size !== ids.length ||
							users.some((item) => !ids.includes(String(item.id)))
						)
							throw new Error("Invalid Durable queue order");
						state.order = ids.filter((id) => id !== barrier?.id).map(Number);
						if (barrier) {
							if (state.barrier && cut !== 0) throw new Error("Compaction already running");
							barrier.before = state.order.slice(0, cut);
						}
						break;
					}
					case "recall": {
						if (command.id === state.compact?.id && !state.barrier) {
							delete state.compact;
							break;
						}
						const user = users.find((i) => String(i.id) === command.id);
						if (!user) throw new Error("Input no longer queued");
						const record = await tx.submission(user.id);
						if (record?.status !== "queued" || !record.requestId?.startsWith("user:"))
							throw new Error("Unverified queued input");
						// abortSubmission 不接受 tx。先封住放置窗口，最终裁决仍只认 Pi 的原 ID。
						state.withdrawing = user.id;
						return {
							id: user.id,
							input: restoreInput(user.content, record.requestId.slice(5), user.entry?.data),
						};
					}
				}
			}, ctx);
			if (recall) {
				const status = await harness.abortSubmission(recall.id, ctx, root.id);
				if (status !== "aborted") throw new Error("Durable withdrawal not confirmed");
				await root.commit(async (tx) => {
					const { state } = await inspectInbox(tx, root.id);
					if (state.withdrawing !== recall.id) throw new Error("Lost Durable withdrawal");
					delete state.withdrawing;
					if (state.order) state.order = state.order.filter((id) => id !== recall.id);
				}, ctx);
			}
			queue.changed();
			if (!session.busy && command.kind !== "pause") session.scheduleRelease();
			return recall?.input;
		},
	};
}
