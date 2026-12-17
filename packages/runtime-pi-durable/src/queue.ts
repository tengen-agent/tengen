import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type Conversation,
	type Harness,
	InboxDoc,
	type SubmissionId,
	type SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { RuntimeSessionQueueController, RuntimeSessionQueueStateView } from "@tengen/runtime-core";
import { controls, type Intent } from "./admission.js";
import type { SessionEvents } from "./events.js";
import { type InputModes, unsupported } from "./ports.js";
import { turn } from "./projection.js";

export class Queue implements RuntimeSessionQueueController {
	readonly queuePersistence = "backend";
	intent?: Intent;
	private paused = false;
	private items: { id: SubmissionId; behavior: "steer" | "followUp"; displayText: string }[] = [];
	constructor(
		private readonly events: SessionEvents,
		private readonly modes: InputModes,
		private readonly active: () => number | undefined,
		private readonly resume: (id?: SubmissionId) => Promise<void>,
	) {}

	async refresh(harness: Harness, root: Conversation) {
		const inbox = await harness.snapshot(InboxDoc, root.id, ctx);
		const state = await harness.snapshot(controls, root.id, ctx);
		this.paused = state?.paused ?? false;
		this.items = (inbox?.items ?? []).flatMap((item) =>
			item.mode === "write"
				? []
				: [
						{
							id: item.id,
							behavior: item.mode,
							displayText:
								typeof item.content === "string"
									? item.content
									: item.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(""),
						},
					],
		);
	}

	placed(id: SubmissionId) {
		const previous = this.items.length;
		this.items = this.items.filter((item) => item.id !== id);
		if (previous !== this.items.length) this.changed();
	}
	settled(record: SubmissionRecord) {
		if (record.status === "unanswered" && this.items.length) this.paused = true;
		const changed = this.intent || this.paused;
		this.intent = undefined;
		if (changed) this.changed();
	}
	changed() {
		this.events.emit({ type: "queue.changed", ...this.readQueueState(), snapshot: null });
	}
	readQueueState() {
		return {
			paused: this.paused,
			stopRequestedTurnId: this.intent?.stop && this.intent.run ? turn(this.intent.run) : undefined,
			entries: this.items.map((item) => ({
				...item,
				id: String(item.id),
				pendingAtCheckpoint: this.intent?.priority === item.id || undefined,
			})),
		} satisfies RuntimeSessionQueueStateView;
	}
	readSteeringMode() {
		return this.modes.steering;
	}
	readFollowUpMode() {
		return this.modes.followUp;
	}
	readSteeringMessages() {
		return this.items.filter((i) => i.behavior === "steer").map((i) => i.displayText);
	}
	readFollowUpMessages() {
		return this.items.filter((i) => i.behavior === "followUp").map((i) => i.displayText);
	}
	readPendingMessageCount() {
		return this.items.length;
	}
	async sendQueuedNow(id: string) {
		const item = this.items.find((item) => String(item.id) === id);
		if (!item) return "missing" as const;
		const run = this.active();
		if (!run) {
			await this.resume(item.id);
			return "started" as const;
		}
		this.intent = { ...this.intent, run, priority: item.id };
		this.changed();
		return "promoted" as const;
	}
	resumeQueue() {
		return this.resume();
	}
	// 这些旧端口同步返回成功，不能在 Durable 提交前乐观应答，也不能用旁路文件恢复。
	readQueueSnapshot() {
		return this.readQueueState();
	}
	restoreQueue(): never {
		return unsupported("sidecar restore");
	}
	clear(): never {
		return unsupported("synchronous queue clear");
	}
	removeQueued(): never {
		return unsupported("synchronous withdrawal");
	}
	reorderQueuedFollowUps(): never {
		return unsupported("synchronous reorder");
	}
	enqueueContextCompaction(): never {
		return unsupported("synchronous compaction queue");
	}
}
