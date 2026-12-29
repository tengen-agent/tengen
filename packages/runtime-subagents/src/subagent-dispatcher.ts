import {
	emptyUsage,
	isValidTaskName,
	type SubagentCoordinatorOptions,
	type SubagentRecoveryState,
	type SubagentSnapshot,
	type SubagentSpawnRequest,
	type SubagentTypeDefinition,
	type SubagentTypeId,
	taskPath,
} from "./contracts.js";
import { normalizeSubagentRecoveryState } from "./recovery.js";
import { isTerminalStatus } from "./snapshot.js";
import { SubagentPool } from "./subagent-pool.js";
import { SubagentRun, type SubagentRunHooks } from "./subagent-run.js";
import { formatDefaultSubagentTaskMessage } from "./task-message.js";

const DEFAULT_MAX_CONCURRENT = 3;
const MAX_TERMINAL_HANDLES = 50;

export interface SubagentDispatcherOptions<TProfile> extends SubagentCoordinatorOptions<TProfile> {
	readonly onTerminal: (snapshot: SubagentSnapshot) => void;
}

export class SubagentDispatcher<TProfile> {
	private readonly pool: SubagentPool<TProfile>;
	private readonly clock: { now(): number };
	private readonly idGenerator: { next(): string };
	private readonly lifecycleAbortController = new AbortController();
	private readonly startOperations = new Set<Promise<void>>();
	private readonly cleanupOperations = new Set<Promise<void>>();
	private disposed = false;
	private disposePromise: Promise<void> | undefined;

	constructor(private readonly options: SubagentDispatcherOptions<TProfile>) {
		this.clock = options.clock ?? { now: () => Date.now() };
		this.idGenerator = options.idGenerator ?? {
			next: () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
		};
		this.pool = new SubagentPool(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
	}

	capacity() {
		return this.pool.capacity();
	}

	setMaxConcurrent(maxConcurrent: number, maxQueued?: number): void {
		this.assertNotDisposed();
		this.pool.setMaxConcurrent(maxConcurrent, maxQueued);
		this.drainQueue();
	}

	list(): readonly SubagentSnapshot[] {
		return this.pool.list();
	}

	get(target: string): SubagentSnapshot | undefined {
		return this.pool.resolve(target)?.readSnapshot();
	}

	registeredTypeIds(): readonly SubagentTypeId[] {
		return this.options.typeRegistry.ids();
	}

	restore(state: SubagentRecoveryState): readonly SubagentSnapshot[] {
		this.assertNotDisposed();
		if (this.pool.size > 0) throw new Error("SubagentCoordinator recovery requires an empty coordinator");
		const snapshots = normalizeSubagentRecoveryState(state, this.options.parentSessionId, this.clock.now());
		for (const snapshot of snapshots) this.pool.add(this.createRun(snapshot));
		this.emitUpdate();
		return this.list();
	}

	clearFinished(): number {
		if (this.disposed) return 0;
		const removed = this.pool.removeFinished();
		for (const run of removed) this.trackCleanup(run.dispose());
		if (removed.length > 0) this.emitUpdate();
		return removed.length;
	}

	async spawn(request: SubagentSpawnRequest): Promise<SubagentSnapshot> {
		this.assertNotDisposed();
		if (request.reservedId !== undefined && !this.pool.hasCapacity) return this.spawnMany([request])[0]!;
		const taskName = this.validateRequest(request);
		if (!this.pool.hasCapacity) {
			throw new Error(
				`Too many active subagents (${this.pool.activeCount}/${this.pool.maxConcurrent}). Wait or interrupt one before spawning more.`,
			);
		}
		const run = this.reserve(request, taskName, "pending");
		if (!this.pool.acquire(run)) throw new Error("Subagent concurrency slot changed during spawn");
		this.emitUpdate();
		await this.startRun(run);
		return run.readSnapshot();
	}

	spawnMany(requests: readonly SubagentSpawnRequest[]): readonly SubagentSnapshot[] {
		this.assertNotDisposed();
		if (requests.length === 0) throw new Error("dispatch requires at least one workflow");

		// 新入口保留同类历史。仅旧批派兼容以已完成任务名替换旧项的语义。
		const keepHistory = requests.some(({ reservedId }) => reservedId !== undefined);
		const requestedTypes = new Set(keepHistory ? [] : requests.map((request) => request.agentType));
		const reusableTaskNames = new Set(
			this.pool
				.values()
				.filter(
					(run) =>
						!this.pool.isActive(run) &&
						requestedTypes.has(run.agentType) &&
						(run.status === "completed" || run.status === "failed"),
				)
				.map((run) => run.taskName),
		);
		const seen = new Set<string>();
		const ids = new Set<string>();
		const validated = requests.map((request) => {
			const taskName = this.validateRequest(request, reusableTaskNames);
			if (seen.has(taskName)) throw new Error(`Duplicate task_name "${taskName}" in this dispatch`);
			seen.add(taskName);
			const id = request.reservedId ?? this.temporaryId(taskName);
			if (ids.has(id) || this.pool.resolve(id)) throw new Error(`Subagent id "${id}" is already registered`);
			ids.add(id);
			return { request, taskName, id };
		});

		// 完成全部校验后再同步预留，整批拒绝时不得启动任何任务或清理旧记录。
		const { availableSlots, availableQueueSlots } = this.pool.capacity();
		if (validated.length - availableSlots > availableQueueSlots) {
			throw new Error(
				`QUEUE_FULL: batch rejected; ${availableSlots} execution slots and ${availableQueueSlots} queue slots available`,
			);
		}
		if (!keepHistory) this.clearCompletedByTypes(requestedTypes);
		const runs = validated.map(({ request, taskName, id }) => {
			const hasSlot = this.pool.hasCapacity;
			const run = this.reserve(request, taskName, hasSlot ? "pending" : "queued", id);
			if (hasSlot) {
				if (!this.pool.acquire(run)) throw new Error("Subagent concurrency slot changed during dispatch");
			} else {
				this.pool.enqueue(run);
			}
			return run;
		});
		// 工厂可同步失败，先完成整批身份预留，避免屏障只看见部分成员。
		for (const run of runs) {
			if (run.status === "pending") void this.startRunInBackground(run);
		}
		this.emitUpdate();
		return runs.map((run) => run.readSnapshot());
	}

	async append(
		target: string,
		message: string,
		mode: "queue" | "immediate",
		title?: string,
	): Promise<SubagentSnapshot> {
		this.assertNotDisposed();
		if (!message.trim()) throw new Error("message must be non-empty");
		if (mode !== "queue" && mode !== "immediate") throw new Error("invalid append mode");
		const run = this.requireRun(target);
		this.requireType(run.agentType);
		const mayStart = isTerminalStatus(run.status) && !this.pool.isActive(run) && this.pool.hasCapacity;
		const mayQueue = mayStart || this.pool.capacity().availableQueueSlots > 0;
		const appended = run.append(message, mode, title?.trim() || undefined, mayQueue);
		this.enqueueFollowUp(run);
		this.drainQueue();
		await appended;
		return run.readSnapshot();
	}

	async sendMessage(target: string, message: string): Promise<SubagentSnapshot> {
		this.assertNotDisposed();
		if (!message.trim()) throw new Error("message must be non-empty");
		const run = this.requireRun(target);
		await run.sendMessage(message);
		return run.readSnapshot();
	}

	async followUp(target: string, message: string): Promise<SubagentSnapshot> {
		this.assertNotDisposed();
		if (!message.trim()) throw new Error("message must be non-empty");
		const run = this.requireRun(target);
		if (!isTerminalStatus(run.status)) {
			await run.followUpActive(message);
			return run.readSnapshot();
		}

		await run.waitForSettled();
		this.assertNotDisposed();
		const type = this.requireType(run.agentType);
		if (!this.pool.acquire(run)) {
			throw new Error(`Too many active subagents (${this.pool.maxConcurrent} max)`);
		}
		try {
			await run.resume(message, type);
			return run.readSnapshot();
		} catch (error) {
			await run.fail(error, "Unable to reopen subagent");
			throw error;
		}
	}

	retryFailed(id: string, expectedGeneration: number): void {
		this.assertNotDisposed();
		const run = this.requireRun(id);
		const current = run.readSnapshot();
		if (
			current.id !== id ||
			current.status !== "failed" ||
			current.generation !== expectedGeneration ||
			current.queuedCount
		) {
			throw new Error("STALE_SUBAGENT_FAILURE");
		}
		this.requireType(current.agentType);
		if (!current.sessionFile || !this.options.factory.reopen) throw new Error("NOT_RESUMABLE");
		if ((this.pool.isActive(run) || !this.pool.hasCapacity) && !this.pool.capacity().availableQueueSlots) {
			throw new Error("QUEUE_FULL: no queue slot available");
		}
		run.queueRetry();
		this.enqueueFollowUp(run);
		this.drainQueue();
	}

	interrupt(target: string): SubagentSnapshot {
		this.assertNotDisposed();
		const run = this.requireRun(target);
		if (run.status === "queued") this.pool.removeQueued(run);
		return run.interrupt();
	}

	/** Unconditional stop of every live child, for a user-initiated session interrupt. */
	interruptAll(): readonly SubagentSnapshot[] {
		this.assertNotDisposed();
		return this.list()
			.filter((snapshot) => !isTerminalStatus(snapshot.status) || snapshot.queuedCount)
			.map((snapshot) => this.interrupt(snapshot.id));
	}

	resolveTargets(targets: readonly string[] | undefined): readonly SubagentSnapshot[] {
		if (!targets || targets.length === 0) return this.list();
		return targets.map((target) => this.requireRun(target).readSnapshot());
	}

	dispose(): Promise<void> {
		if (this.disposePromise) return this.disposePromise;
		this.disposed = true;
		this.lifecycleAbortController.abort();
		this.pool.clearScheduling();
		this.disposePromise = this.performDispose();
		return this.disposePromise;
	}

	private async performDispose(): Promise<void> {
		const initial = this.pool.values().map((run) => run.dispose());
		await Promise.allSettled([...initial, ...this.startOperations, ...this.cleanupOperations]);
		await Promise.allSettled(this.pool.values().map((run) => run.dispose()));
		this.emitUpdate();
	}

	private temporaryId(taskName: string): string {
		return `pending-${taskName}-${this.idGenerator.next()}`;
	}

	private reserve(
		request: SubagentSpawnRequest,
		taskName: string,
		status: "pending" | "queued",
		id = request.reservedId ?? this.temporaryId(taskName),
	): SubagentRun<TProfile> {
		const snapshot: SubagentSnapshot = {
			id,
			taskName,
			path: taskPath(taskName),
			agentType: request.agentType,
			status,
			task: request.message,
			parentSessionId: this.options.parentSessionId,
			...(request.originToolCallId ? { originToolCallId: request.originToolCallId } : {}),
			startedAt: this.clock.now(),
			usage: emptyUsage(),
			generation: 0,
			title: request.title?.trim() || undefined,
			deliveryMode: request.deliveryMode ?? "terminal",
			batchId: request.batchId,
		};
		const run = this.createRun(snapshot, request);
		this.pool.add(run);
		return run;
	}

	private createRun(snapshot: SubagentSnapshot, request?: SubagentSpawnRequest): SubagentRun<TProfile> {
		const hooks: SubagentRunHooks<TProfile> = {
			rekey: (owner, previousId, nextId) => this.pool.rekey(owner, previousId, nextId),
			onChanged: () => this.emitUpdate(),
			onTerminal: (terminal) => this.handleTerminal(terminal),
			onSettled: (owner) => this.handleSettled(owner),
			onError: (error, operation) => this.reportError(error, operation),
		};
		const run = new SubagentRun(snapshot, request, {
			factory: this.options.factory,
			lifecycle: this.options.lifecycle,
			clock: this.clock,
			signal: this.lifecycleAbortController.signal,
			formatInitialMessage: this.options.formatInitialMessage ?? formatDefaultSubagentTaskMessage,
			hooks,
		});
		return run;
	}

	private async startRun(run: SubagentRun<TProfile>): Promise<void> {
		try {
			await this.trackStart(run.start(this.requireType(run.agentType)));
		} catch (error) {
			if (!isTerminalStatus(run.status)) await run.fail(error);
			throw error;
		}
	}

	private startRunInBackground(run: SubagentRun<TProfile>): Promise<void> {
		return this.startRun(run).catch((error) => {
			if (!this.disposed) this.reportError(error, `start subagent "${run.taskName}"`);
		});
	}

	private handleTerminal(snapshot: SubagentSnapshot): void {
		this.safeCallback(() => this.options.onTerminal(snapshot), "publish subagent terminal snapshot");
	}

	private handleSettled(run: SubagentRun<TProfile>): void {
		if (this.disposed) return;
		this.pool.release(run);
		this.enqueueFollowUp(run);
		this.trimTerminalHandles();
		this.drainQueue();
	}

	private enqueueFollowUp(run: SubagentRun<TProfile>): void {
		if (this.disposed || !run.prepareFollowUp()) return;
		this.pool.enqueue(run);
		this.emitUpdate();
	}

	private drainQueue(): void {
		if (this.disposed) return;
		while (this.pool.hasCapacity) {
			const run = this.pool.takeNext();
			if (!run) return;
			run.activateQueued();
			void this.startRunInBackground(run);
		}
	}

	private clearCompletedByTypes(types: ReadonlySet<SubagentTypeId>): void {
		const removed = this.pool.removeFinished(
			(snapshot) =>
				types.has(snapshot.agentType) && (snapshot.status === "completed" || snapshot.status === "failed"),
		);
		for (const run of removed) this.trackCleanup(run.dispose());
	}

	private trimTerminalHandles(): void {
		const terminal = this.pool
			.values()
			.filter((run) => isTerminalStatus(run.status) && !this.pool.isActive(run) && run.hasLiveHandle)
			.sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0));
		while (terminal.length > MAX_TERMINAL_HANDLES) {
			const run = terminal.shift();
			if (run) this.trackCleanup(run.releaseHandle());
		}
	}

	private validateRequest(request: SubagentSpawnRequest, reusableTaskNames: ReadonlySet<string> = new Set()): string {
		if (
			request.reservedId !== undefined &&
			(!request.reservedId.trim() || request.reservedId.trim() !== request.reservedId)
		) {
			throw new Error("reservedId must be a non-empty, trimmed id");
		}
		const taskName = request.taskName.trim();
		if (!isValidTaskName(taskName)) {
			throw new Error(
				`Invalid task_name "${request.taskName}". Use lowercase letters, digits, underscore; start with a letter; not "root".`,
			);
		}
		if (!request.message.trim()) throw new Error("message must be non-empty");
		this.requireType(request.agentType);
		if (this.pool.hasTaskName(taskName) && !reusableTaskNames.has(taskName)) {
			throw new Error(`task_name "${taskName}" is already used in this session`);
		}
		return taskName;
	}

	private requireRun(target: string): SubagentRun<TProfile> {
		const run = this.pool.resolve(target);
		if (!run) throw new Error(`Subagent "${target}" not found`);
		return run;
	}

	private requireType(agentType: string): SubagentTypeDefinition<TProfile> {
		const type = this.options.typeRegistry.get(agentType);
		if (!type) {
			const known = this.options.typeRegistry.ids().join(", ") || "(none)";
			throw new Error(`Unknown agent_type "${agentType}". Registered: ${known}`);
		}
		return type;
	}

	private trackStart<T>(operation: Promise<T>): Promise<T> {
		const settlement = operation.then(
			() => undefined,
			() => undefined,
		);
		this.startOperations.add(settlement);
		void settlement.finally(() => this.startOperations.delete(settlement));
		return operation;
	}

	private trackCleanup(operation: Promise<void>): void {
		const settlement = operation.catch((error) => this.reportError(error, "dispose subagent child"));
		this.cleanupOperations.add(settlement);
		void settlement.finally(() => this.cleanupOperations.delete(settlement));
	}

	private emitUpdate(): void {
		this.safeCallback(() => this.options.onUpdate?.(this.list()), "publish subagent update");
	}

	private safeCallback(callback: () => void, operation: string): void {
		try {
			callback();
		} catch (error) {
			this.reportError(error, operation);
		}
	}

	private reportError(error: unknown, operation: string): void {
		try {
			this.options.onError?.(error, operation);
		} catch {
			// Error observers cannot change scheduler state.
		}
	}

	private assertNotDisposed(): void {
		if (this.disposed) throw new Error("SubagentCoordinator is disposed");
	}
}
