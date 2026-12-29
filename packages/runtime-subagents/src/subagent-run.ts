import type {
	SubagentChildFactory,
	SubagentChildHandle,
	SubagentLifecycle,
	SubagentSnapshot,
	SubagentSpawnRequest,
	SubagentTypeDefinition,
} from "./contracts.js";
import { cloneSnapshot, isActiveStatus, isTerminalStatus, mutableSnapshot } from "./snapshot.js";

const MAX_STOP_CONTINUATIONS = 8;

export interface SubagentRunHooks<TProfile> {
	rekey(run: SubagentRun<TProfile>, previousId: string, nextId: string): void;
	onChanged(): void;
	onTerminal(snapshot: SubagentSnapshot): void;
	onSettled(run: SubagentRun<TProfile>): void;
	onError(error: unknown, operation: string): void;
}

export interface SubagentRunOptions<TProfile> {
	readonly factory: SubagentChildFactory<TProfile>;
	readonly lifecycle?: SubagentLifecycle;
	readonly clock: { now(): number };
	readonly signal: AbortSignal;
	readonly formatInitialMessage: (snapshot: SubagentSnapshot, message: string) => string;
	readonly hooks: SubagentRunHooks<TProfile>;
}

export class SubagentRun<TProfile> {
	private readonly snapshot;
	private handle?: SubagentChildHandle;
	private unsubscribe?: () => void;
	private queuedRequest?: SubagentSpawnRequest;
	private readonly reservedId?: string;
	private readonly followUps: ({ message: string; title?: string } | { retry: true })[] = [];
	private retrying = false;
	private supplements: string[] = [];
	private injection?: Promise<void>;
	private opening?: Promise<void>;
	private startLifecycleCompleted: boolean;
	private stopContinuationCount = 0;
	private executionEpoch: number;
	private endingEpoch: number | undefined;
	private waitingForEndEpoch: number | undefined;
	private settled = false;
	private settlement: Promise<void>;
	private resolveSettlement: () => void = () => {};
	private disposePromise: Promise<void> | undefined;
	private disposed = false;

	constructor(
		snapshot: SubagentSnapshot,
		queuedRequest: SubagentSpawnRequest | undefined,
		private readonly options: SubagentRunOptions<TProfile>,
	) {
		this.snapshot = mutableSnapshot(snapshot);
		this.queuedRequest = queuedRequest;
		this.reservedId = queuedRequest?.reservedId;
		this.startLifecycleCompleted = snapshot.sessionFile !== undefined;
		this.executionEpoch = snapshot.status === "queued" ? 0 : 1;
		this.settlement = this.createSettlement();
		if (isTerminalStatus(snapshot.status)) {
			this.settled = true;
			this.resolveSettlement();
		}
	}

	get id(): string {
		return this.snapshot.id;
	}

	get taskName(): string {
		return this.snapshot.taskName;
	}

	get agentType(): string {
		return this.snapshot.agentType;
	}

	get status(): SubagentSnapshot["status"] {
		return this.snapshot.status;
	}

	/** 已进入全局 FIFO 的续做仍在 followUps 队首，只有首次派发才另计一项。 */
	get waitingCount(): number {
		return this.followUps.length + (this.status === "queued" && this.queuedRequest ? 1 : 0);
	}

	get hasLiveHandle(): boolean {
		return this.handle !== undefined;
	}

	get endedAt(): number | undefined {
		return this.snapshot.endedAt;
	}

	readSnapshot(): SubagentSnapshot {
		const snapshot = cloneSnapshot(this.snapshot);
		return this.followUps.length ? { ...snapshot, queuedCount: this.followUps.length } : snapshot;
	}

	/** 只在上一轮已交付终态、释放名额后，才把本 child 的队首加入全局 FIFO。 */
	prepareFollowUp(): boolean {
		if (!this.settled || !isTerminalStatus(this.status) || !this.followUps.length || this.disposed) return false;
		this.beginExecution("queued");
		return true;
	}

	queueRetry(): void {
		// 失败事件可能早于旧句柄的释放。沿用续做队列，等结算完成再重开。
		if (!this.startLifecycleCompleted) throw new Error("NOT_RESUMABLE");
		this.followUps.push({ retry: true });
	}

	activateQueued(): void {
		if (this.snapshot.status !== "queued") throw new Error(`Subagent "${this.taskName}" is not queued`);
		if (!this.queuedRequest) {
			const next = this.followUps.shift();
			if (!next) throw new Error(`Subagent "${this.taskName}" has no queued continuation`);
			if ("retry" in next) this.retrying = true;
			else {
				this.snapshot.task = next.message;
				this.snapshot.title = next.title ?? this.snapshot.title;
			}
		}
		this.executionEpoch += 1;
		this.snapshot.status = "pending";
		this.options.hooks.onChanged();
	}

	start(type: SubagentTypeDefinition<TProfile>): Promise<void> {
		if (this.status !== "pending") throw new Error(`Subagent "${this.taskName}" is not pending`);
		return this.trackOpening(this.queuedRequest ? this.create(type) : this.reopen(type));
	}

	private trackOpening(operation: Promise<void>): Promise<void> {
		this.opening = operation;
		return operation.finally(() => {
			if (this.opening === operation) this.opening = undefined;
		});
	}

	private async create(type: SubagentTypeDefinition<TProfile>): Promise<void> {
		const request = this.queuedRequest;
		if (!request) throw new Error(`Subagent "${this.taskName}" has no queued request`);
		this.queuedRequest = undefined;
		const epoch = this.executionEpoch;
		const handle = await this.options.factory.create(request, type, this.options.signal);
		if (!this.isCurrent(epoch) || this.disposed) {
			await this.disposeForeignHandle(handle, "dispose stale created child");
			throw new Error(
				this.disposed || this.options.signal.aborted
					? "Parent session disposed during subagent spawn"
					: "Subagent changed during spawn",
			);
		}
		try {
			this.attachHandle(handle);
		} catch (error) {
			await this.disposeForeignHandle(handle, "dispose child with conflicting identity");
			throw error;
		}
		const lifecycle = await this.options.lifecycle?.beforeStart?.({
			id: this.snapshot.id,
			agentType: this.snapshot.agentType,
			message: request.message,
		});
		if (!this.isCurrent(epoch)) return;
		if (isTerminalStatus(this.status)) return;
		if (lifecycle?.blockedReason) throw new SubagentStartBlockedError(lifecycle.blockedReason);
		this.startLifecycleCompleted = true;
		void this.runPrompt(
			epoch,
			this.options.formatInitialMessage(this.readSnapshot(), lifecycle?.message ?? request.message),
		);
	}

	async append(
		message: string,
		mode: "queue" | "immediate",
		title: string | undefined,
		mayQueue: boolean,
	): Promise<void> {
		if (
			isTerminalStatus(this.status) &&
			!this.handle &&
			!(this.snapshot.sessionFile && this.options.factory.reopen)
		) {
			throw new Error(`Subagent "${this.taskName}" has no resumable session`);
		}
		const next = this.status === "queued" && !this.queuedRequest ? this.followUps[0] : this.snapshot;
		// 恢复只使用已保存的用户输入，重开期间收到的新消息留给下一轮。
		if (
			mode === "immediate" &&
			(this.status === "queued" || this.status === "pending") &&
			!this.retrying &&
			next &&
			!("retry" in next)
		) {
			this.supplements.push(message);
			if (title) next.title = title;
			this.options.hooks.onChanged();
			return;
		}

		const entry = { message, title };
		if (mayQueue) this.followUps.push(entry);
		const handle = this.handle;
		const injectMessage = handle?.tryInject?.bind(handle);
		if (mode !== "immediate" || this.status !== "running" || !injectMessage || this.endingEpoch !== undefined) {
			if (!mayQueue) throw new Error("QUEUE_FULL: no queue slot available");
			this.options.hooks.onChanged();
			return;
		}

		// 先占据原有 FIFO 位置。确认当前轮已消费才撤销排队；停止清空队列，迟到确认不能复活任务。
		const epoch = this.executionEpoch;
		const inject = async () => {
			// 等待前一条确认期间当前轮可能已结束，此时本条继续留在队列。
			if (!this.isCurrent(epoch) || this.endingEpoch === epoch) {
				if (!mayQueue) throw new Error("QUEUE_FULL: immediate message could not be queued");
				return;
			}
			let consumed: boolean | undefined;
			try {
				consumed = await injectMessage(message);
				if (!consumed && !mayQueue) throw new Error("QUEUE_FULL: immediate message was not consumed or queued");
			} finally {
				if (this.isCurrent(epoch)) {
					// 抛错时无法确认是否已消费，不自动重投造成重复副作用。
					if (mayQueue && consumed !== false) this.followUps.splice(this.followUps.indexOf(entry), 1);
					if (consumed && title) this.snapshot.title = title;
					this.options.hooks.onChanged();
				}
			}
		};
		const operation = (this.injection ?? Promise.resolve()).then(inject);
		// 由 append 调用方接收原始错误；终态只需等待顺序裁决完成。
		const settled = operation.catch(() => undefined);
		this.injection = settled;
		try {
			await operation;
		} finally {
			if (this.injection === settled) this.injection = undefined;
		}
	}

	async sendMessage(message: string): Promise<void> {
		if (!this.handle) throw new Error(`Subagent "${this.taskName}" has no live session`);
		await this.handle.sendMessage(message);
	}

	async followUpActive(message: string): Promise<void> {
		if (!this.handle) throw new Error(`Subagent "${this.taskName}" has no live session`);
		await this.handle.followUp(message);
		if (isActiveStatus(this.snapshot.status)) {
			this.snapshot.task = message;
			this.options.hooks.onChanged();
		}
	}

	async resume(message: string, type: SubagentTypeDefinition<TProfile>): Promise<void> {
		if (!isTerminalStatus(this.snapshot.status)) throw new Error(`Subagent "${this.taskName}" is still active`);
		if (!this.settled) await this.waitForSettled();
		this.snapshot.task = message;
		this.beginExecution("pending");
		this.options.hooks.onChanged();
		return this.trackOpening(this.reopen(type));
	}

	private async reopen(type: SubagentTypeDefinition<TProfile>): Promise<void> {
		const epoch = this.executionEpoch;
		if (!this.handle) {
			const reopen = this.options.factory.reopen;
			if (!reopen) throw new Error(`Subagent "${this.id}" is not live and reopen is not supported`);
			const handle = await reopen(this.readSnapshot(), type, this.options.signal);
			if (!this.isCurrent(epoch) || this.disposed) {
				await this.disposeForeignHandle(handle, "dispose stale reopened child");
				throw new Error(
					this.disposed || this.options.signal.aborted
						? "Parent session disposed during subagent reopen"
						: "Subagent changed during reopen",
				);
			}
			try {
				this.attachHandle(handle);
			} catch (error) {
				await this.disposeForeignHandle(handle, "dispose reopened child with conflicting identity");
				throw error;
			}
		}
		const message = this.retrying ? undefined : this.snapshot.task;
		this.retrying = false;
		void this.runPrompt(epoch, message);
	}

	interrupt(): SubagentSnapshot {
		return this.interruptExecution(true);
	}

	private interruptExecution(abortChild: boolean): SubagentSnapshot {
		if (isTerminalStatus(this.snapshot.status)) {
			if (this.followUps.length) {
				this.followUps.length = 0;
				this.options.hooks.onChanged();
			}
			return this.readSnapshot();
		}
		const epoch = this.executionEpoch;
		this.executionEpoch += 1;
		const handle = this.handle;
		this.queuedRequest = undefined;
		if (this.snapshot.status === "running" && this.snapshot.generation === 0) {
			this.snapshot.finalText = handle?.getLastAssistantText();
		}
		this.updateUsage();
		this.commitTerminal("interrupted");
		this.options.hooks.onTerminal(this.readSnapshot());
		void this.settleInterruptedExecution(epoch, abortChild ? handle : undefined);
		return this.readSnapshot();
	}

	async fail(error: unknown, prefix?: string): Promise<void> {
		if (isTerminalStatus(this.snapshot.status)) return;
		this.executionEpoch += 1;
		this.queuedRequest = undefined;
		if (this.snapshot.status === "running" && this.snapshot.generation === 0) {
			this.snapshot.finalText = this.handle?.getLastAssistantText();
		}
		this.updateUsage();
		const failure = describeFailure(error);
		this.snapshot.errorCode = failure.code;
		this.commitTerminal("failed", prefix ? `${prefix}: ${failure.message}` : failure.message);
		this.options.hooks.onTerminal(this.readSnapshot());
		await this.releaseHandle();
		this.markSettled();
	}

	waitForSettled(): Promise<void> {
		return this.settlement;
	}

	releaseHandle(): Promise<void> {
		this.detachSubscriptions();
		const handle = this.handle;
		this.handle = undefined;
		if (!handle) return Promise.resolve();
		return this.disposeForeignHandle(handle, `dispose child "${this.taskName}"`);
	}

	dispose(): Promise<void> {
		if (this.disposePromise) return this.disposePromise;
		this.disposePromise = this.performDispose();
		return this.disposePromise;
	}

	private async performDispose(): Promise<void> {
		this.disposed = true;
		if (!isTerminalStatus(this.snapshot.status)) this.interrupt();
		await this.waitForSettled();
		await this.releaseHandle();
	}

	private beginExecution(status: "queued" | "pending"): void {
		this.executionEpoch += 1;
		this.stopContinuationCount = 0;
		this.retrying = false;
		this.endingEpoch = undefined;
		this.snapshot.status = status;
		this.snapshot.endedAt = undefined;
		this.snapshot.errorMessage = undefined;
		this.snapshot.errorCode = undefined;
		this.snapshot.finalText = undefined;
		this.snapshot.deliveryMode = "terminal";
		this.snapshot.batchId = undefined;
		this.beginSettlement();
	}

	private attachHandle(handle: SubagentChildHandle): void {
		const previousId = this.snapshot.id;
		if ((this.reservedId !== undefined || this.snapshot.generation > 0) && previousId !== handle.sessionId) {
			throw new Error(`Subagent session id "${handle.sessionId}" does not match reserved id "${previousId}"`);
		}
		this.options.hooks.rekey(this, previousId, handle.sessionId);
		this.snapshot.id = handle.sessionId;
		this.snapshot.sessionFile = handle.sessionFile;
		this.handle = handle;
		this.unsubscribe = handle.subscribe((event) => {
			if (this.snapshot.status === "running" && (event.type === "retry.start" || event.type === "retry.end")) {
				if (event.type === "retry.start") this.snapshot.retryAttempt = event.attempt;
				else delete this.snapshot.retryAttempt;
				this.options.hooks.onChanged();
				return;
			}
			if (event.type === "agent_start" && this.snapshot.status === "pending") {
				this.snapshot.status = "running";
				this.options.hooks.onChanged();
			}
			// 只有已返回排队或流式回执的句柄才靠后续事件结束；早到的 agent_end 不是成功回执。
			if (event.type === "agent_end" && this.waitingForEndEpoch === this.executionEpoch) {
				this.waitingForEndEpoch = undefined;
				void this.onChildAgentEnd(this.executionEpoch);
			}
		});
	}

	private async runPrompt(epoch: number, message: string | undefined): Promise<void> {
		const handle = this.handle;
		if (!handle || !this.isCurrent(epoch)) return;
		try {
			this.snapshot.status = "running";
			this.options.hooks.onChanged();
			if (!this.isCurrent(epoch)) return;
			this.waitingForEndEpoch = undefined;
			let outcome: Awaited<ReturnType<SubagentChildHandle["prompt"]>>;
			if (message === undefined) {
				if (!handle.retry) throw new Error("NOT_RESUMABLE");
				outcome = await handle.retry();
			} else {
				const prompt = [message, ...this.supplements].join("\n\n");
				this.supplements = [];
				outcome = await handle.prompt(prompt);
			}
			if (!this.isCurrent(epoch) || this.snapshot.status !== "running") return;
			if (outcome?.status === "failed") return await this.fail(outcome.error);
			if (outcome?.status === "cancelled") {
				this.interruptExecution(false);
				return;
			}
			if (outcome?.status === "queued" || handle.isStreaming()) {
				this.waitingForEndEpoch = epoch;
			} else {
				await this.onChildAgentEnd(epoch);
			}
		} catch (error) {
			if (this.isCurrent(epoch) && isActiveStatus(this.snapshot.status)) await this.fail(error);
		}
	}

	private async onChildAgentEnd(epoch: number): Promise<void> {
		if (!this.isCurrent(epoch) || !isActiveStatus(this.snapshot.status) || this.endingEpoch === epoch) return;
		this.endingEpoch = epoch;
		try {
			if (this.injection) await this.injection;
			if (!this.isCurrent(epoch)) return;
			this.snapshot.finalText = this.handle?.getLastAssistantText();
			this.updateUsage();
			let continuation: string | undefined;
			if (this.startLifecycleCompleted) {
				try {
					continuation = (
						await this.options.lifecycle?.beforeStop?.({
							id: this.snapshot.id,
							agentType: this.snapshot.agentType,
							generation: this.snapshot.generation,
							stopHookActive: this.stopContinuationCount > 0,
							lastAssistantText: this.snapshot.finalText,
							sessionFile: this.snapshot.sessionFile,
							interrupted: false,
						})
					)?.continuation;
				} catch (error) {
					this.options.hooks.onError(error, "subagent beforeStop lifecycle");
				}
			}
			if (!this.isCurrent(epoch) || !isActiveStatus(this.snapshot.status)) return;
			if (continuation && this.handle && this.stopContinuationCount < MAX_STOP_CONTINUATIONS) {
				this.stopContinuationCount += 1;
				this.endingEpoch = undefined;
				void this.runPrompt(epoch, continuation);
				return;
			}
			this.commitTerminal("completed");
			this.options.hooks.onTerminal(this.readSnapshot());
			this.markSettled();
		} finally {
			if (this.endingEpoch === epoch) this.endingEpoch = undefined;
		}
	}

	private async settleInterruptedExecution(epoch: number, handle: SubagentChildHandle | undefined): Promise<void> {
		if (handle) {
			try {
				await handle.abort();
				await handle.waitForIdle();
			} catch (error) {
				this.options.hooks.onError(error, "abort subagent child");
			}
		}
		if (this.startLifecycleCompleted) {
			try {
				await this.options.lifecycle?.beforeStop?.({
					id: this.snapshot.id,
					agentType: this.snapshot.agentType,
					generation: this.snapshot.generation,
					stopHookActive: this.stopContinuationCount > 0,
					lastAssistantText: this.snapshot.finalText,
					sessionFile: this.snapshot.sessionFile,
					interrupted: true,
				});
			} catch (error) {
				this.options.hooks.onError(error, "interrupted subagent beforeStop lifecycle");
			}
		}
		// 工厂或重开操作可能仍在分配句柄；迟到资源释放之前不能让出并发槽。
		if (this.opening) await Promise.allSettled([this.opening]);
		if (this.executionEpoch === epoch + 1) this.markSettled();
	}

	private commitTerminal(status: "completed" | "failed" | "interrupted", error?: string): void {
		if (status !== "completed") {
			this.followUps.length = 0;
			this.supplements = [];
			this.injection = undefined;
		}
		this.snapshot.status = status;
		delete this.snapshot.retryAttempt;
		this.snapshot.endedAt = this.options.clock.now();
		this.snapshot.errorMessage = error;
		this.snapshot.generation += 1;
		this.options.hooks.onChanged();
	}

	private updateUsage(): void {
		const usage = this.handle?.readUsage?.();
		if (usage) this.snapshot.usage = { ...usage };
	}

	private detachSubscriptions(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}

	private async disposeForeignHandle(handle: SubagentChildHandle, operation: string): Promise<void> {
		try {
			await handle.dispose();
		} catch (error) {
			this.options.hooks.onError(error, operation);
		}
	}

	private isCurrent(epoch: number): boolean {
		return this.executionEpoch === epoch && !this.disposed;
	}

	private beginSettlement(): void {
		this.settled = false;
		this.settlement = this.createSettlement();
	}

	private createSettlement(): Promise<void> {
		return new Promise((resolve) => {
			this.resolveSettlement = resolve;
		});
	}

	private markSettled(): void {
		if (this.settled) return;
		this.settled = true;
		this.resolveSettlement();
		this.options.hooks.onSettled(this);
	}
}

// 只提取公开的错误码和消息；不序列化 provider 响应、堆栈或任意 details。
function describeFailure(error: unknown): { code?: string; message: string } {
	let code: string | undefined;
	let value = error;
	for (let depth = 0; depth < 3 && value && typeof value === "object"; depth++) {
		if ("code" in value && typeof value.code === "string" && /^[\w.-]{1,80}$/u.test(value.code)) code ??= value.code;
		if ("message" in value && typeof value.message === "string" && value.message.trim()) {
			value = value.message;
			break;
		}
		value = "error" in value ? value.error : "cause" in value ? value.cause : undefined;
	}
	const text = typeof value === "string" ? value.trim() : "";
	if (!text || text === "[object Object]") return { code, message: "Subagent failed without an error message" };
	const message = text
		.replace(/\s+/gu, " ")
		.replace(/\bbearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
		.replace(/\bsk-[a-z0-9_-]{8,}\b/giu, "[REDACTED]")
		.replace(
			/(["']?(?:api[_-]?key|token|authorization|password|cookie)["']?\s*[:=]\s*["']?)[^"'\s,;}]+/giu,
			"$1[REDACTED]",
		);
	return { code, message: message.slice(0, 2048) };
}

export class SubagentStartBlockedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SubagentStartBlockedError";
	}
}
