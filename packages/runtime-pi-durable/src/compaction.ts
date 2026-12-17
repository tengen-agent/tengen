import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { CompactionTask, type TaskId } from "@earendil-works/pi-durable";
import type { RuntimeSessionContextController } from "@tengen/runtime-core";
import { controls, inspectInbox } from "./admission.js";
import { unsupported } from "./ports.js";
import { reconcileBarrier } from "./recovery.js";
import type { DurableSession } from "./session.js";

export class Compaction implements RuntimeSessionContextController {
	private running?: Promise<unknown>;
	get busy() {
		return Boolean(this.running);
	}
	private task?: TaskId;
	private controller?: AbortController;
	constructor(private readonly session: DurableSession) {}
	readState() {
		return { isCompacting: this.busy, autoCompactionEnabled: false };
	}
	setAutoCompactionEnabled(enabled: boolean) {
		if (enabled) unsupported("auto compaction");
	}
	async summarize(): Promise<never> {
		return unsupported("external summary");
	}
	abortCompaction() {
		void this.cancel().catch(() => console.warn("Durable compaction cancellation failed"));
	}
	async cancel() {
		this.controller?.abort();
		if (this.task) await this.session.harness.abortTask(this.task, ctx);
	}
	async stop() {
		const pending = this.running;
		await this.cancel();
		// 调用者仍从原 compact Promise 接收错误；关闭方只等待收尾。
		if (pending) await Promise.allSettled([pending]);
	}
	async compact(request?: { readonly customInstructions?: string }) {
		this.session.assertOpen();
		if (this.session.busy) throw new Error("Durable session busy");
		this.controller = new AbortController();
		const running = this.perform(this.controller.signal, request?.customInstructions);
		this.running = running;
		try {
			return await running;
		} finally {
			this.running = undefined;
			this.controller = undefined;
		}
	}
	private async perform(signal: AbortSignal, instructions?: string) {
		const { session } = this;
		const { root, bridge, harness } = session;
		let bound = false;
		try {
			await root.commit(async (tx) => {
				const { state, live, inbox } = await inspectInbox(tx, root.id);
				if (live.run || inbox.items.length || state.barrier || state.paused)
					throw new Error("Durable compaction blocked");
				const page = await tx.scanTasks(
					{ conversationId: root.id, kind: CompactionTask.definition.name, order: "descending" },
					1,
				);
				session.assertOpen();
				signal.throwIfAborted();
				await bridge.begin(tx, root.id, undefined, signal, "manual_compaction");
				bound = true;
				state.barrier = { previous: page.items[0]?.id ?? 0 };
			}, ctx);
			const id = await root.compact(instructions, ctx);
			this.task = id;
			if (signal.aborted) await this.cancel();
			await root.commit(async (tx) => {
				const state = await tx.doc(controls, root.id);
				if (!state.barrier) throw new Error("Lost compaction barrier");
				state.barrier.task = id;
			}, ctx);
			const task = await harness.waitForTask(id, ctx);
			await root.commit((tx) => reconcileBarrier(tx, root), ctx);
			const last = session.projection.document.entries.at(-1);
			if (
				task.state.outcome.status !== "completed" ||
				!task.state.outcome.result.submissionId ||
				last?.type !== "compaction"
			)
				throw new Error("No committed Durable summary");
			return last;
		} finally {
			if (bound) bridge.end();
			this.task = undefined;
		}
	}
}
