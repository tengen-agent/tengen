import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
	type CommitObservation,
	type Conversation,
	ConversationBusy,
	createRegistry,
	Harness,
	type Storage,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	type RuntimeModelSelectionStrategy,
	type RuntimeSessionTurnControl,
	type RuntimeTurnPrompt,
	type RuntimeTurnPromptOutcome,
	runtimeError,
} from "@tengen/runtime-core";
import { admit, controls, inspectInbox, owner, policy, prepare } from "./admission.js";
import { Compaction } from "./compaction.js";
import { SessionEvents } from "./events.js";
import { ModelBridge } from "./model.js";
import { type DurableHostBinding, InputModes } from "./ports.js";
import { type Projection, submissions, turn } from "./projection.js";
import { Queue } from "./queue.js";
import { preflight, restoreProjection, verifyRecovery } from "./recovery.js";
import { readRegistry } from "./tool.js";

export async function offlineDocument(path: string, sessionId: string) {
	const storage = await openNodeSqliteStorage(path);
	let harness: Harness | undefined;
	try {
		const records = await submissions(storage);
		harness = await Harness.open(
			storage,
			{ models: createModels(), registry: createRegistry(), readOnly: true },
			ctx,
		);
		const root = await harness.root(ctx);
		return (await restoreProjection(harness, root, records, sessionId)).document;
	} finally {
		await (harness ?? storage).close(ctx);
	}
}

export class DurableSession implements RuntimeSessionTurnControl {
	readonly modes = new InputModes();
	readonly events: SessionEvents;
	readonly queue: Queue;
	readonly bridge: ModelBridge;
	readonly compaction: Compaction;
	projection!: Projection;
	root!: Conversation;
	harness!: Harness;
	private storage?: Storage;
	private observer?: CommitObservation;
	private closing = false;
	private retryStorageClose = false;
	private failure?: Error;
	private idlePriority?: SubmissionId;

	constructor(
		readonly path: string,
		readonly binding: DurableHostBinding,
	) {
		this.events = new SessionEvents(binding.sessionId);
		this.queue = new Queue(
			this.events,
			this.modes,
			() => this.projection.active,
			(id) => this.release(true, id),
		);
		this.bridge = new ModelBridge(binding, this.events, () => this.readActiveTurnId());
		this.compaction = new Compaction(this);
	}

	async open(existing: boolean, requestedModel?: string) {
		const { binding, bridge } = this;
		const storage = await openNodeSqliteStorage(this.path);
		this.storage = storage;
		const records = existing ? await preflight(storage) : [];
		const tools = readRegistry(binding, this.events, () => this.readActiveTurnId());
		this.harness = await Harness.open(
			storage,
			{
				models: () => bridge.models,
				registry: tools.registry,
				inboxPolicy: policy(this.modes, () =>
					this.idlePriority ? { priority: this.idlePriority } : this.queue.intent,
				),
				settings: {
					afterFailedRun: "keep",
					retry: { enabled: true, maxRetries: 1, baseDelayMs: 100 },
					compaction: { enabled: false, keepRecentTokens: 1 },
				},
				onReport: (report) => {
					if (report.kind === "storage_failed" || report.kind === "listener_error") this.fail(report.kind);
				},
			},
			ctx,
		);
		this.root = await this.harness.root(ctx, {
			init: async (tx, id) => {
				if (existing) throw new Error("Missing Durable root");
				const { sessionId, agentId, cwd, revision } = binding;
				Object.assign(await tx.doc(owner, id), {
					sessionId,
					agentId,
					cwd,
					revision,
					createdAt: Date.now(),
					defaultModelKey: this.currentModelKey(),
				});
				await tx.doc(controls, id);
			},
		});
		this.projection = await restoreProjection(
			this.harness,
			this.root,
			records,
			binding.sessionId,
			binding,
			() => bridge.contextWindow,
		);
		await verifyRecovery(this.root, records);
		// 临时模型只出现在执行记录中；恢复时不从最后一条助手消息猜测默认模型。
		if (requestedModel !== undefined) {
			await this.selectModel(requestedModel, "if-changed");
		} else if (existing) {
			const saved = await this.harness.snapshot(owner, this.root.id, ctx);
			if (saved?.defaultModelKey !== undefined && saved.defaultModelKey !== this.currentModelKey()) {
				await this.applyModel(saved.defaultModelKey, "if-changed");
			}
		}
		await this.queue.refresh(this.harness, this.root);
		this.observer = this.harness.observeCommits({
			advance: (publication) => {
				for (const change of publication.changes) {
					if (change.type === "entry") tools.committed(change.value);
					if (change.type === "submission" && change.value.status === "placed") this.queue.placed(change.value.id);
				}
				const terminal = this.projection.advance(publication, this.events);
				if (terminal) {
					tools.clear();
					this.bridge.end();
					this.queue.settled(terminal);
					// 不从提交观察者重入 Session。只有上一批事实已提交后才可准入下一轮。
					queueMicrotask(() => {
						if (!this.closing && !this.failure)
							void this.release(false).catch(() => {
								if (!this.closing) this.fail("queue_reconciliation_failed");
							});
					});
				}
			},
			end: () => {
				if (!this.closing) this.fail("storage_failed");
			},
		});
	}

	private currentModelKey(): string {
		const model = this.binding.model.readCurrentModel();
		if (!model) throw new Error("Missing Durable session model");
		return `${model.provider}/${model.id}`;
	}

	private async applyModel(key: string, strategy: RuntimeModelSelectionStrategy) {
		try {
			await this.binding.model.selectModel(key, strategy);
		} catch {
			// 目录与凭证解析器的原始异常可能携带认证材料，不越过宿主边界。
			throw new Error("Durable model or credential unavailable");
		}
	}

	async selectModel(key: string, strategy: RuntimeModelSelectionStrategy) {
		this.assertOpen();
		await this.applyModel(key, strategy);
		this.assertOpen();
		await this.root.commit(async (tx) => {
			// 目录解析可能乱序返回；只保存 RuntimeModel 最终接受的选择。
			const state = await tx.doc(owner, this.root.id);
			state.defaultModelKey = this.currentModelKey();
		}, ctx);
	}

	private fail(code: string) {
		if (this.failure) return;
		this.failure = new Error(`Durable session failed: ${code}`);
		const error = runtimeError("INTERNAL_ERROR", this.failure.message, false);
		const turnId = this.readActiveTurnId();
		if (turnId) {
			this.projection.active = undefined;
			this.events.emit({ type: "conversation.turn.failed", turnId, error });
		} else this.events.emit({ type: "error", error });
		this.bridge.end(true);
		queueMicrotask(() => {
			void this.harness?.close(ctx).catch(() => console.warn("Durable storage close failed"));
		});
	}
	assertOpen() {
		if (this.failure) throw this.failure;
		if (this.closing) throw new Error("Durable session closed");
	}
	get busy() {
		return this.projection.active !== undefined || this.compaction.busy;
	}
	readActiveTurnId() {
		return this.projection?.active ? turn(this.projection.active) : undefined;
	}
	requestStopAtCheckpoint(id: string) {
		this.assertOpen();
		if (!this.projection.active) return "idle" as const;
		if (this.readActiveTurnId() !== id) return "stale" as const;
		if (this.queue.intent?.stop) return "already_requested" as const;
		this.queue.intent = { ...this.queue.intent, run: this.projection.active, stop: true };
		this.queue.changed();
		return "requested" as const;
	}

	/** 只执行一次取消和退订。即使取消报错，仍需独立确认存储关闭。 */
	async stop() {
		if (this.closing) return;
		this.closing = true;
		this.bridge.cancelPreparation();
		try {
			// 不在未完成族核验的回滚路径调用 abort（它本身会启用调度）。
			if (this.observer && !this.failure) {
				if (this.compaction.busy) await this.compaction.stop();
				await this.root.abort(ctx);
			}
		} finally {
			this.observer?.detach();
			this.events.close();
			this.bridge.end(true);
		}
	}

	async closeStorage() {
		if (!this.harness || this.retryStorageClose) return this.storage?.close(ctx);
		try {
			await this.harness.close(ctx);
			await this.harness.closed;
		} catch (error) {
			// Pi 缓存首次 close 的拒绝。只有 Harness 确已终止，下一次清理才可直接
			// 请求原 Storage 确认关闭；它若仍拒绝，写者锁继续保留。
			void this.harness.closed.then((end) => {
				// Pi 保留首次故障，早于关闭的写入错误可能遮住后续关闭错误。
				this.retryStorageClose = end.kind === "failed";
			});
			throw error;
		}
	}

	private async release(explicit: boolean, priority?: SubmissionId) {
		this.assertOpen();
		const released = await this.root.commit(async (tx) => {
			this.assertOpen();
			const { live, state, inbox } = await inspectInbox(tx, this.root.id);
			if (live.run || state.barrier) {
				if (explicit) throw new Error("Durable session busy");
				return [];
			}
			if (explicit) state.paused = false;
			if (state.paused || !inbox.items.length) return [];
			if (priority && !inbox.items.some((item) => item.id === priority)) throw new Error("Missing queued input");
			try {
				await this.bind(tx);
			} catch (error) {
				if (explicit || !(error instanceof Error && error.name === "AbortError")) throw error;
				state.paused = true;
				return [];
			}
			this.idlePriority = priority;
			try {
				return await this.root.releaseInbox(tx);
			} finally {
				this.idlePriority = undefined;
			}
		}, ctx);
		if (released.length && !this.closing) this.harness.resume();
		await this.queue.refresh(this.harness, this.root);
		this.queue.changed();
	}

	private async bind(tx: Tx, request?: RuntimeTurnPrompt, signal?: AbortSignal) {
		this.assertOpen();
		signal?.throwIfAborted();
		await this.bridge.begin(tx, this.root.id, request, signal);
		this.assertOpen();
	}

	private async send(request: RuntimeTurnPrompt, mode: "prompt" | "queue" | "wait" | "replay", signal?: AbortSignal) {
		this.assertOpen();
		const snapshot = structuredClone(request);
		const input = prepare(snapshot, this.binding.sessionId);
		const result = await this.root.commit((tx) => {
			this.assertOpen();
			signal?.throwIfAborted();
			return admit(tx, this.root, snapshot, input, mode, async () => {
				await this.bind(tx, snapshot, signal);
				signal?.throwIfAborted();
			});
		}, ctx);
		if (result?.queued) {
			await this.queue.refresh(this.harness, this.root);
			this.queue.changed();
		}
		return result;
	}

	private async wait(id: SubmissionId): Promise<RuntimeTurnPromptOutcome> {
		const submission = await this.harness.submission(id, ctx);
		if (!submission) throw new Error("Missing Durable submission");
		const record = await submission.wait(ctx);
		if (this.failure) throw this.failure;
		return this.projection.outcome(record);
	}

	async replayPrompt(request: RuntimeTurnPrompt) {
		const result = await this.send(request, "replay");
		if (!result) return undefined;
		return this.outcome(result);
	}
	async prompt(request: RuntimeTurnPrompt): Promise<RuntimeTurnPromptOutcome> {
		const result = await this.send(request, "prompt");
		if (!result) throw new Error("Missing Durable admission");
		return this.outcome(result);
	}
	private async outcome(result: { id: SubmissionId; queued: boolean }): Promise<RuntimeTurnPromptOutcome> {
		if (result.queued)
			return {
				status: "queued",
				queueItemId: String(result.id),
				pendingCount: this.queue.readPendingMessageCount(),
			};
		return this.wait(result.id);
	}
	async promptWhenAvailable(request: RuntimeTurnPrompt, signal?: AbortSignal): Promise<RuntimeTurnPromptOutcome> {
		const snapshot = structuredClone(request);
		const context = signal ? withAbortSignal(signal, ctx) : ctx;
		for (;;) {
			this.assertOpen();
			await this.root.waitForIdle(context);
			let result: Awaited<ReturnType<DurableSession["send"]>>;
			try {
				result = await this.send(snapshot, "wait", signal);
			} catch (error) {
				if (error instanceof ConversationBusy) continue;
				throw error;
			}
			if (!result) throw new Error("Missing Durable admission");
			const { id, queued, existing } = result;
			if (queued)
				return { status: "queued", queueItemId: String(id), pendingCount: this.queue.readPendingMessageCount() };
			const cancel = () => {
				if (!existing && !this.closing && this.projection.active === id)
					void this.abort().catch(() => this.fail("abort_failed"));
			};
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				if (signal?.aborted) cancel();
				return await this.wait(id);
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		}
	}
	async queuePromptIfRunning(request: RuntimeTurnPrompt) {
		const result = await this.send(request, "queue");
		if (!result) return { status: "idle" as const };
		if (!result.queued) throw new Error("Submission already placed");
		return {
			status: "queued" as const,
			behavior: request.streamingBehavior ?? ("followUp" as const),
			pendingCount: this.queue.readPendingMessageCount(),
			id: String(result.id),
		};
	}
	async abort() {
		this.assertOpen();
		this.bridge.cancelPreparation();
		if (this.compaction.busy) return this.compaction.stop();
		await this.root.abort(ctx);
	}
	async continue() {
		this.assertOpen();
		const id = await this.root.commit(async (tx) => {
			const { state, live, inbox } = await inspectInbox(tx, this.root.id);
			if (state.paused || state.barrier || live.run || inbox.items.length || !live.runFailure)
				throw new Error("Durable continuation blocked");
			await this.bind(tx);
			const id = await this.root.admit(tx, { type: "continue" });
			await tx.appendEntry(this.root.id, { kind: "tengen.continue", data: id });
			return id;
		}, ctx);
		const result = await this.wait(id);
		if (result.error) throw result.error;
	}
	retry() {
		return this.continue();
	}
	async rename(name: string) {
		this.assertOpen();
		await this.root.commit(async (tx) => {
			const { state, live } = await inspectInbox(tx, this.root.id);
			if (state.barrier || live.run) throw new Error("Durable session busy");
			await tx.appendEntry(this.root.id, { kind: "tengen.name", data: name });
		}, ctx);
	}
}
