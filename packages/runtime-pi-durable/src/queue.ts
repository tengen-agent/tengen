import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type CommitPublication,
	type Conversation,
	type Harness,
	InboxDoc,
	type InboxState,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { RuntimeSessionQueueController, RuntimeSessionQueueStateView } from "@tengen/runtime-core";
import { controls, type Intent, orderItems } from "./admission.js";
import type { SessionEvents } from "./events.js";
import { type InputModes, unsupported } from "./ports.js";
import { turn } from "./projection.js";

export class Queue implements RuntimeSessionQueueController {
	readonly queuePersistence = "backend";
	commands?: RuntimeSessionQueueController["commands"];
	intent?: Intent;
	revision = 0;
	private selected = ROOT_CONVERSATION_ID;
	private barrier?: { id: string; before: readonly number[] };
	private paused = false;
	private items: { id: SubmissionId; behavior: "steer" | "followUp"; displayText: string }[] = [];
	constructor(
		private readonly events: SessionEvents,
		private readonly modes: InputModes,
		private readonly active: () => number | undefined,
		private readonly resume: (id?: SubmissionId) => Promise<void>,
	) {}

	private state?: Readonly<ReturnType<typeof controls.definition.initial>>;
	private inbox?: Readonly<InboxState>;
	async refresh(harness: Harness, root: Conversation) {
		this.selected = root.id;
		this.inbox = await harness.snapshot(InboxDoc, root.id, ctx);
		this.state = await harness.snapshot(controls, root.id, ctx);
		this.project();
	}
	// 初始快照之后只接收原子发布，不能拼接两次独立读取之间不同修订的顺序与内容。
	advance(publication: CommitPublication) {
		let changed = false;
		for (const change of publication.changes) {
			if (change.type !== "document" || change.kind !== "change" || change.conversationId !== this.selected)
				continue;
			if (change.record.kind === controls.definition.kind) this.state = change.value as typeof this.state;
			else if (change.record.kind === InboxDoc.definition.kind) this.inbox = change.value as typeof this.inbox;
			else continue;
			changed = true;
		}
		if (changed) {
			this.project();
			if (this.intent?.priorities)
				this.intent.priorities = this.intent.priorities.filter((id) => this.items.some((i) => i.id === id));
		}
	}
	private project() {
		const { state, inbox } = this;
		this.paused = state?.paused ?? false;
		this.revision = state?.revision ?? 0;
		this.barrier = state?.compact;
		this.items = orderItems(inbox?.items ?? [], state?.order).flatMap((item) =>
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

	settled(record: SubmissionRecord) {
		if (record.status === "unanswered" && this.readPendingMessageCount()) this.paused = true;
		const changed = this.intent || this.paused;
		const priorities = this.intent?.priorities;
		this.intent = record.status === "done" && priorities?.length && !this.paused ? { priorities } : undefined;
		if (changed) this.changed();
	}
	changed() {
		this.events.emit({ type: "queue.changed", ...this.readQueueState(), snapshot: null });
	}
	readQueueState() {
		const entries: RuntimeSessionQueueStateView["entries"][number][] = this.items.map((item) => ({
			...item,
			id: String(item.id),
			pendingAtCheckpoint: this.intent?.priorities?.includes(item.id) || undefined,
		}));
		const barrier = this.barrier;
		if (barrier)
			entries.splice(this.items.filter((i) => barrier.before.includes(i.id)).length, 0, {
				id: barrier.id,
				behavior: "followUp",
				kind: "context_compaction",
				displayText: "",
			});
		return {
			revision: this.revision,
			paused: this.paused,
			stopRequestedTurnId: this.intent?.stop && this.intent.run ? turn(this.intent.run) : undefined,
			entries,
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
		return this.items.length + Number(Boolean(this.barrier));
	}
	async sendQueuedNow(id: string) {
		const item = this.items.find((item) => String(item.id) === id);
		if (!item) return "missing" as const;
		if (this.barrier && !this.barrier.before.includes(item.id)) throw new Error("Compaction barrier");
		const run = this.active();
		if (!run) {
			await this.resume(item.id);
			return "started" as const;
		}
		this.intent = { ...this.intent, run, priorities: [...new Set([...(this.intent?.priorities ?? []), item.id])] };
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
