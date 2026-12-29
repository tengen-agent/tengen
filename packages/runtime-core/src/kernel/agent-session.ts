import type {
	AgentSessionState,
	QueuedSessionInput,
	QueuedSessionInputResult,
	QueueSessionInputIfRunningResult,
	RuntimeInputRequestPreparer,
	SessionContextRecord,
	SessionInput,
	SessionInputQueueMode,
	SessionInputRequest,
	SessionQueueOperation,
	SessionSendOptions,
	SessionSendResult,
	SessionStreamingBehavior,
	TurnInputQueue,
	TurnResult,
	TurnSessionIdentity,
} from "./contracts.js";
import {
	KERNEL_ERROR_CODES,
	KernelError,
	sessionBusyError,
	sessionClosedError,
	turnPersistenceError,
} from "./errors.js";
import {
	type ClearedSessionInputs,
	SessionInputQueue,
	type SessionInputQueueEntry,
	type SessionInputQueueSnapshot,
} from "./session-input-queue.js";
import type { TurnPipeline } from "./turn-pipeline.js";

export interface CreateAgentSessionOptions {
	readonly id: string;
	readonly pipeline: TurnPipeline;
	readonly agentId?: string;
	readonly cwd?: string;
	readonly steeringMode?: SessionInputQueueMode;
	readonly followUpMode?: SessionInputQueueMode;
	/** 输入队列任何可观察变化后的同步回调；宿主用于镜像广播与持久化（ADR-0060）。 */
	readonly onQueueChange?: (snapshot: SessionInputQueueSnapshot) => void;
	/** 执行排到 follow-up 队首的宿主操作；操作不进入 Turn/模型消息。 */
	readonly onQueueOperation?: (operation: SessionQueueOperation, signal: AbortSignal) => Promise<void>;
	readonly onQueueOperationError?: (operation: SessionQueueOperation, error: unknown) => Promise<void> | void;
}

export class AgentSession {
	private readonly identity: MutableTurnSessionIdentity;
	private readonly pipeline: TurnPipeline;
	private readonly inputQueue: SessionInputQueue;
	private readonly turnInputQueue: TurnInputQueue;
	private readonly onQueueOperation: CreateAgentSessionOptions["onQueueOperation"];
	private readonly onQueueOperationError: CreateAgentSessionOptions["onQueueOperationError"];
	private currentState: AgentSessionState = "idle";
	private activeController: AbortController | undefined;
	private activeTurn: Promise<SessionSendResult> | undefined;
	private activeQueueOperation: { readonly id: string; readonly operation: SessionQueueOperation } | undefined;
	private emptyContinuationRequested = false;
	private continuationDrain: Promise<void> | undefined;
	private inputRequestPreparer: RuntimeInputRequestPreparer | undefined;
	private readonly continuationContext: SessionContextRecord[] = [];
	private readonly nextTurnContext: SessionContextRecord[] = [];
	private contextWrite: Promise<void> = Promise.resolve();
	private readonly continuationContextWaiters: ContinuationWaiter[] = [];
	private readonly emptyContinuationWaiters: ContinuationWaiter[] = [];
	/** 已在当前活动 Turn 内被消费的异步上下文等待方；随本轮结果一起 settle。 */
	private readonly activeTurnContinuationWaiters: ContinuationWaiter[] = [];

	private constructor(options: CreateAgentSessionOptions) {
		this.identity = new MutableTurnSessionIdentity(options.id);
		this.pipeline = options.pipeline;
		this.inputQueue = new SessionInputQueue({
			steeringMode: options.steeringMode,
			followUpMode: options.followUpMode,
			onChange: options.onQueueChange,
		});
		this.turnInputQueue = {
			boundary: this.inputQueue,
			takeSteering: () => this.inputQueue.takeSteering(),
			takeFollowUps: () => this.inputQueue.takeFollowUps(),
			takeSteeringInputs: () => this.inputQueue.takeSteeringInputs(),
			takeFollowUpInputs: () => this.inputQueue.takeFollowUpInputs(),
			takeAsyncContext: () => this.takePendingContinuationContextForActiveTurn(),
			enqueueFollowUps: (messages, enqueueOptions) => this.inputQueue.enqueueFollowUps(messages, enqueueOptions),
		};
		this.onQueueOperation = options.onQueueOperation;
		this.onQueueOperationError = options.onQueueOperationError;
	}

	static async create(options: CreateAgentSessionOptions): Promise<AgentSession> {
		const session = new AgentSession(options);
		await options.pipeline.createSession(options.id, options.cwd, options.agentId);
		return session;
	}

	static async resume(options: CreateAgentSessionOptions): Promise<AgentSession> {
		const session = new AgentSession(options);
		await options.pipeline.resumeSession(options.id);
		return session;
	}

	get state(): AgentSessionState {
		return this.currentState;
	}

	get id(): string {
		return this.identity.sessionId;
	}

	get activeTurnId(): string | undefined {
		return this.inputQueue.activeTurnId;
	}

	requestStopAtCheckpoint(turnId: string): "requested" | "already_requested" | "idle" | "stale" {
		if (!this.activeTurnId) return "idle";
		if (this.activeTurnId !== turnId || this.currentState !== "running") return "stale";
		if (this.inputQueue.stopRequested) return "already_requested";
		this.rejectContinuationWaiters(continuationCancelledError());
		this.inputQueue.requestStop();
		return "requested";
	}

	get pendingMessageCount(): number {
		return this.inputQueue.pendingCount;
	}

	getSteeringMessages(): readonly SessionInput["message"][] {
		return this.inputQueue.steeringInputs.flatMap((input) => (input.message ? [input.message] : []));
	}

	getFollowUpMessages(): readonly SessionInput["message"][] {
		return this.inputQueue.followUpInputs.flatMap((input) => (input.message ? [input.message] : []));
	}

	get steeringMode(): SessionInputQueueMode {
		return this.inputQueue.steeringMode;
	}

	get followUpMode(): SessionInputQueueMode {
		return this.inputQueue.followUpMode;
	}

	setSteeringMode(mode: SessionInputQueueMode): void {
		this.inputQueue.setSteeringMode(mode);
	}

	setFollowUpMode(mode: SessionInputQueueMode): void {
		this.inputQueue.setFollowUpMode(mode);
	}

	async send(input: SessionInput): Promise<TurnResult>;
	async send(input: SessionInput, options: SessionSendOptions): Promise<SessionSendResult>;
	async send(input: SessionInput, options: SessionSendOptions = {}): Promise<SessionSendResult> {
		await this.contextWrite;
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		if (this.currentState !== "idle") {
			if (!options.streamingBehavior) throw sessionBusyError();
			return this.queueInput(options.streamingBehavior, input);
		}

		const trailingContext = [...(input.trailingContext ?? []), ...this.nextTurnContext.splice(0)];
		return this.startTurn(trailingContext.length > 0 ? { ...input, trailingContext } : input);
	}

	async sendRequest(
		request: SessionInputRequest,
		options: SessionSendOptions = {},
		preparer?: RuntimeInputRequestPreparer,
	): Promise<SessionSendResult> {
		await this.contextWrite;
		if (preparer) this.inputRequestPreparer = preparer;
		if (this.currentState === "closed" || this.currentState === "closing") throw sessionClosedError();
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		if (this.currentState !== "idle") {
			if (!options.streamingBehavior) throw sessionBusyError();
			const behavior = this.queueBehaviorAfterOperations(options.streamingBehavior);
			const { id, pendingCount } = this.inputQueue.enqueueRequestWithId(behavior, request);
			return { status: "queued", behavior, pendingCount, id };
		}
		return this.startRequest(request, preparer ?? this.inputRequestPreparer);
	}

	/**
	 * Waits behind the actual active Turn instead of treating a transient busy state
	 * as a failed request. Admission remains owned by this Session: once the previous
	 * Turn releases, the state check and start happen without an intervening await.
	 *
	 * An abort while waiting only cancels this request. After admission, the same
	 * signal owns and cancels the newly-started Turn.
	 */
	async sendRequestWhenAvailable(
		request: SessionInputRequest,
		preparer?: RuntimeInputRequestPreparer,
		signal?: AbortSignal,
	): Promise<SessionSendResult> {
		if (preparer) this.inputRequestPreparer = preparer;
		while (true) {
			await this.contextWrite;
			signal?.throwIfAborted();
			if (this.currentState === "closed" || this.currentState === "closing") throw sessionClosedError();
			if (this.currentState === "recovery_required") throw turnPersistenceError();
			if (this.currentState === "idle") {
				return this.startRequest(request, preparer ?? this.inputRequestPreparer, signal);
			}
			const activeTurn = this.activeTurn;
			if (!activeTurn) {
				await Promise.resolve();
				continue;
			}
			await waitForTurnRelease(activeTurn, signal);
		}
	}

	/**
	 * 原子地把输入加入正在运行的 Turn；空闲时不启动新 Turn。
	 * 宿主据此可在返回 idle 后走自己的正常 admission，避免先读状态再 prompt 的竞态。
	 */
	async queueRequestIfRunning(
		request: SessionInputRequest,
		behavior: SessionStreamingBehavior,
		preparer?: RuntimeInputRequestPreparer,
	): Promise<QueueSessionInputIfRunningResult> {
		await this.contextWrite;
		if (preparer) this.inputRequestPreparer = preparer;
		if (this.currentState === "closed" || this.currentState === "closing") throw sessionClosedError();
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		if (this.currentState === "idle") return { status: "idle" };
		const queuedBehavior = this.queueBehaviorAfterOperations(behavior);
		const { id, pendingCount } = this.inputQueue.enqueueRequestWithId(queuedBehavior, request);
		return { status: "queued", behavior: queuedBehavior, pendingCount, id };
	}

	async continue(): Promise<TurnResult> {
		await this.contextWrite;
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		if (this.currentState !== "idle") throw sessionBusyError();
		return this.startTurn();
	}

	async retry(expectedFailedTurnId?: string): Promise<TurnResult> {
		await this.contextWrite;
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		if (this.currentState !== "idle") throw sessionBusyError();
		return this.startTurn(undefined, [], { expectedFailedTurnId });
	}

	/**
	 * 请求投递异步上下文或续跑。
	 *
	 * 活动 Turn 期间到达的上下文会优先在当前 Turn 的安全边界以非打断方式注入，
	 * 避免等本轮结束后另起新 Turn；空闲或错过当前 Turn 边界的请求仍会合并，
	 * 并在 Turn 结束后串行启动一次 continuation。后台任务和子代理通知使用该入口，
	 * 避免绕过 Session 的并发状态机。
	 */
	requestContinuation(context: readonly SessionContextRecord[] = []): Promise<void> {
		if (this.currentState === "closed" || this.currentState === "closing") {
			return Promise.reject(sessionClosedError());
		}
		if (this.currentState === "cancelling" || this.inputQueue.stopRequested) {
			return Promise.reject(continuationCancelledError());
		}
		if (this.currentState === "recovery_required") return Promise.reject(turnPersistenceError());
		const completion = new Promise<void>((resolve, reject) => {
			if (context.length > 0) {
				this.continuationContext.push(...context);
				this.continuationContextWaiters.push({ resolve, reject });
			} else {
				this.emptyContinuationRequested = true;
				this.emptyContinuationWaiters.push({ resolve, reject });
			}
		});
		this.scheduleRequestedContinuations();
		return completion;
	}

	steer(input: SessionInput): QueuedSessionInputResult {
		return this.queueInput("steer", input);
	}

	followUp(input: SessionInput): QueuedSessionInputResult {
		return this.queueInput("followUp", input);
	}

	queueContext(
		behavior: SessionStreamingBehavior,
		context: readonly SessionContextRecord[],
	): QueuedSessionInputResult {
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		const queuedBehavior = this.queueBehaviorAfterOperations(behavior);
		return {
			status: "queued",
			behavior: queuedBehavior,
			pendingCount: this.inputQueue.enqueueContext(queuedBehavior, context),
		};
	}

	queueOperation(operation: SessionQueueOperation): QueuedSessionInputResult {
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		if (this.activeQueueOperation?.operation.type === operation.type) {
			return {
				status: "queued",
				behavior: "followUp",
				pendingCount: this.inputQueue.pendingCount + 1,
				id: this.activeQueueOperation.id,
			};
		}
		const { id, pendingCount } = this.inputQueue.enqueueOperationWithId(operation);
		this.startQueuedOperationIfHead();
		return { status: "queued", behavior: "followUp", pendingCount, id };
	}

	queueNextTurnContext(context: readonly SessionContextRecord[]): void {
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		this.nextTurnContext.push(...context);
	}

	recordContext(context: readonly SessionContextRecord[]): Promise<void> {
		if (this.currentState === "closed" || this.currentState === "closing") {
			return Promise.reject(sessionClosedError());
		}
		if (this.currentState === "recovery_required") return Promise.reject(turnPersistenceError());
		const write = this.contextWrite.then(async () => {
			if (this.currentState !== "idle") throw sessionBusyError();
			await this.pipeline.recordContext(this.identity, context);
		});
		this.contextWrite = write.catch(() => undefined);
		return write;
	}

	clearQueue(): ClearedSessionInputs {
		return this.inputQueue.clear();
	}

	listQueue(): SessionInputQueueSnapshot {
		return this.inputQueue.list();
	}

	removeQueued(id: string): boolean {
		return this.inputQueue.remove(id);
	}

	/** 原子撤回一条排队消息供宿主回填编辑；条目已被消费或不可编辑时返回 undefined。 */
	recallQueued(id: string): SessionInputQueueEntry | undefined {
		return this.inputQueue.recall(id);
	}

	reorderQueuedFollowUps(ids: readonly string[]): void {
		this.inputQueue.reorderFollowUps(ids);
	}

	/** 显式提升为 steering；不同于等待整批工具结束的「立即发送」。 */
	promoteQueuedToSteering(id: string): boolean {
		return this.inputQueue.promoteToSteering(id);
	}

	restoreQueue(snapshot: SessionInputQueueSnapshot): void {
		this.inputQueue.restore(snapshot);
		this.startQueuedOperationIfHead();
	}

	/**
	 * 运行中只登记优先意图，消息仍可撤回；空闲时直接启动新 Turn。
	 */
	async sendQueuedNow(
		id: string,
	): Promise<
		| { readonly status: "missing" | "promoted" }
		| { readonly status: "started"; readonly turn: Promise<SessionSendResult> }
	> {
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		await this.contextWrite;
		if (this.activeQueueOperation || this.inputQueue.stopRequested) return { status: "missing" };
		if (this.currentState === "running") {
			return { status: this.inputQueue.markPriority(id) ? "promoted" : "missing" };
		}
		if (this.currentState !== "idle") return { status: "missing" };
		const input = this.inputQueue.takeById(id);
		if (!input) return { status: "missing" };
		this.inputQueue.resume();
		return { status: "started", turn: this.startQueuedInput(input) };
	}

	/**
	 * 解除 pause-on-terminal 并继续消费队列：空闲时以 followUp 队首开启新 turn，
	 * 其余条目由该 turn 的自然停止点接力消费；running 时仅解除暂停。
	 */
	async resumeQueue(): Promise<SessionSendResult | undefined> {
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		this.inputQueue.resume();
		if (this.currentState !== "idle") return undefined;
		await this.contextWrite;
		// contextWrite 让出事件循环期间可能有别的 send 抢先起了 turn；重查状态，
		// 已在跑就把消费交给该 turn 的自然停止点。
		if (this.currentState !== "idle") return undefined;
		if (this.startQueuedOperationIfHead()) return undefined;
		const head = this.inputQueue.takeFollowUpHead();
		if (!head) return undefined;
		return this.startQueuedInput(head);
	}

	/**
	 * `waitMs` bounds how long the caller waits for the turn to unwind. Waiting matters:
	 * the session only returns to `idle` once the turn settles, and a caller that skips
	 * it leaves the next user input to be refused as busy or parked in the queue that the
	 * cancellation just froze. But a tool ignoring its AbortSignal must not be able to
	 * hold a user-initiated stop hostage either, so the wait is bounded, not skipped.
	 * Omit `waitMs` to wait indefinitely.
	 */
	async cancel(reason?: string, options?: { readonly waitMs?: number }): Promise<void> {
		if (this.currentState !== "running" && this.currentState !== "cancelling") return;
		this.currentState = "cancelling";
		// A continuation queued behind the cancelled turn belongs to that turn's
		// background outcome. Letting it start after an explicit stop creates an
		// invisible new turn and can make the next user prompt collide with it.
		this.rejectContinuationWaiters(continuationCancelledError());
		this.activeController?.abort(reason);
		const turn = this.activeTurn;
		if (options?.waitMs === undefined) {
			await turn;
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				turn,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, options.waitMs);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	async close(): Promise<void> {
		if (this.currentState === "closed") return;
		if (!this.activeTurn) {
			await this.contextWrite;
			this.inputQueue.clear();
			this.nextTurnContext.length = 0;
			this.currentState = "closed";
			this.rejectContinuationWaiters(sessionClosedError());
			return;
		}

		this.currentState = "closing";
		this.activeController?.abort("Session closed");
		await this.activeTurn;
		this.inputQueue.clear();
		this.nextTurnContext.length = 0;
		this.currentState = "closed";
		this.rejectContinuationWaiters(sessionClosedError());
	}

	private queueInput(behavior: SessionStreamingBehavior, input: SessionInput): QueuedSessionInputResult {
		if (this.currentState === "closed" || this.currentState === "closing") {
			throw sessionClosedError();
		}
		if (this.currentState === "recovery_required") throw turnPersistenceError();
		const queuedBehavior = this.queueBehaviorAfterOperations(behavior);
		const { id, pendingCount } = this.inputQueue.enqueueWithId(queuedBehavior, input);
		return { status: "queued", behavior: queuedBehavior, pendingCount, id };
	}

	private queueBehaviorAfterOperations(behavior: SessionStreamingBehavior): SessionStreamingBehavior {
		return this.activeQueueOperation || this.inputQueue.hasOperation() ? "followUp" : behavior;
	}

	private async startTurn(
		input?: SessionInput,
		continuationContext: readonly SessionContextRecord[] = [],
		retry?: { readonly expectedFailedTurnId?: string },
	): Promise<TurnResult> {
		this.currentState = "running";
		const controller = new AbortController();
		this.activeController = controller;
		const turn = input
			? this.pipeline.run(this.identity, input, controller.signal, this.turnInputQueue)
			: retry
				? this.pipeline.retry(this.identity, controller.signal, this.turnInputQueue, retry.expectedFailedTurnId)
				: this.pipeline.continue(this.identity, controller.signal, this.turnInputQueue, continuationContext);
		this.activeTurn = turn;

		try {
			const result = await turn;
			if (result.status === "cancelled") {
				this.rejectActiveTurnContinuationWaiters(continuationCancelledError());
			} else {
				this.resolveActiveTurnContinuationWaiters();
			}
			// pause-on-terminal（ADR-0060）：aborted/failed 收尾时冻结残留队列，
			// 避免它们在下一个不相干的 turn 里被自然停止点突然消费。
			if (result.status !== "completed" && this.inputQueue.pendingCount > 0) {
				this.inputQueue.pause();
			}
			return result;
		} catch (error) {
			this.rejectActiveTurnContinuationWaiters(error);
			if (error instanceof KernelError && error.code === KERNEL_ERROR_CODES.TURN_PERSISTENCE) {
				this.currentState = "recovery_required";
			}
			if (this.inputQueue.pendingCount > 0) this.inputQueue.pause();
			throw error;
		} finally {
			this.finishActiveTurn();
		}
	}

	private async startRequest(
		request: SessionInputRequest,
		preparer?: RuntimeInputRequestPreparer,
		signal?: AbortSignal,
	): Promise<SessionSendResult> {
		signal?.throwIfAborted();
		this.currentState = "running";
		const controller = new AbortController();
		this.activeController = controller;
		const abort = () => {
			if (this.activeController !== controller) return;
			this.currentState = "cancelling";
			this.rejectContinuationWaiters(continuationCancelledError());
			controller.abort(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
		const turn = this.pipeline.runRequest(this.identity, request, controller.signal, this.turnInputQueue, preparer);
		this.activeTurn = turn;
		try {
			const result = await turn;
			if (result.status === "cancelled") {
				this.rejectActiveTurnContinuationWaiters(continuationCancelledError());
			} else {
				this.resolveActiveTurnContinuationWaiters();
			}
			if (result.status !== "completed" && result.status !== "handled" && this.inputQueue.pendingCount > 0) {
				this.inputQueue.pause();
			}
			return result;
		} catch (error) {
			this.rejectActiveTurnContinuationWaiters(error);
			if (error instanceof KernelError && error.code === KERNEL_ERROR_CODES.TURN_PERSISTENCE) {
				this.currentState = "recovery_required";
			}
			if (this.inputQueue.pendingCount > 0) this.inputQueue.pause();
			throw error;
		} finally {
			signal?.removeEventListener("abort", abort);
			this.finishActiveTurn();
		}
	}

	private startQueuedInput(input: QueuedSessionInput): Promise<SessionSendResult> {
		if (input.request) return this.startRequest(input.request, this.inputRequestPreparer);
		if (input.message) return this.startTurn(input as SessionInput);
		throw new Error("Queued input does not contain a message or request");
	}

	private startQueuedOperation(entry: {
		readonly id: string;
		readonly operation: SessionQueueOperation;
	}): Promise<SessionSendResult> {
		this.currentState = "running";
		this.activeQueueOperation = entry;
		const controller = new AbortController();
		this.activeController = controller;
		const work = (async (): Promise<SessionSendResult> => {
			try {
				if (!this.onQueueOperation) {
					throw new Error(`Queued operation is unavailable: ${entry.operation.type}`);
				}
				await this.onQueueOperation(entry.operation, controller.signal);
			} catch (error) {
				try {
					await this.onQueueOperationError?.(entry.operation, error);
				} catch (reportError) {
					console.warn("[runtime-core] failed to report queued operation error", reportError);
				}
			} finally {
				if (this.activeQueueOperation?.id === entry.id) this.activeQueueOperation = undefined;
				this.finishActiveTurn(true);
				this.scheduleQueueAfterOperation();
			}
			return { status: "handled", sessionId: this.id };
		})();
		this.activeTurn = work;
		return work;
	}

	private startQueuedOperationIfHead(): boolean {
		if (this.currentState !== "idle" || this.inputQueue.paused || !this.inputQueue.peekFollowUpOperation()) {
			return false;
		}
		const entry = this.inputQueue.takeFollowUpOperationHead();
		if (!entry) return false;
		void this.startQueuedOperation(entry);
		return true;
	}

	private scheduleQueueAfterOperation(): void {
		queueMicrotask(() => {
			if (this.currentState !== "idle" || this.inputQueue.paused) return;
			const entry = this.inputQueue.takeFollowUpOperationHead();
			if (entry) {
				void this.startQueuedOperation(entry);
				return;
			}
			const input = this.inputQueue.takeFollowUpHead();
			if (!input) {
				this.scheduleRequestedContinuations();
				return;
			}
			void this.startQueuedInput(input).catch((error) => {
				console.warn("[runtime-core] queued input after operation crashed", error);
			});
		});
	}

	private hasPendingContinuation(): boolean {
		return this.continuationContext.length > 0 || this.emptyContinuationRequested;
	}

	private takePendingContinuationContextForActiveTurn(): readonly SessionContextRecord[] {
		if (this.currentState !== "running" || this.continuationContext.length === 0) return [];
		const records = this.continuationContext.splice(0);
		this.activeTurnContinuationWaiters.push(...this.continuationContextWaiters.splice(0));
		return records;
	}

	private async drainRequestedContinuations(): Promise<void> {
		while (this.hasPendingContinuation() && this.currentState === "idle") {
			this.emptyContinuationRequested = false;
			const waiters = [...this.continuationContextWaiters.splice(0), ...this.emptyContinuationWaiters.splice(0)];
			const context = this.continuationContext.splice(0);
			try {
				const result = await this.startTurn(undefined, context);
				if (result.status === "cancelled") {
					for (const waiter of waiters) waiter.reject(continuationCancelledError());
				} else {
					for (const waiter of waiters) waiter.resolve();
				}
			} catch (error) {
				for (const waiter of waiters) waiter.reject(error);
			}
		}
	}

	private finishActiveTurn(deferContinuations = false): void {
		// 最后一次检查之后、终态写入期间才到达的优先发送，不能留在已无人消费的队列里。
		const lateInput =
			this.currentState === "running" && !this.inputQueue.paused && !this.inputQueue.stopRequested
				? this.inputQueue.reserve()[0]
				: undefined;
		if (this.inputQueue.stopRequested && this.inputQueue.pendingCount) this.inputQueue.pause();
		this.inputQueue.endTurn();
		this.activeController = undefined;
		this.activeTurn = undefined;
		this.currentState =
			this.currentState === "closing"
				? "closed"
				: this.currentState === "recovery_required"
					? "recovery_required"
					: "idle";
		if (lateInput) {
			const input = this.inputQueue.takeById(lateInput.id);
			if (input) {
				void this.startQueuedInput(input).catch((error) => {
					console.warn("[runtime-core] late checkpoint input failed", error);
				});
				return;
			}
		}
		const operationStarted = this.startQueuedOperationIfHead();
		if (!deferContinuations && !operationStarted) this.scheduleRequestedContinuations();
	}

	private scheduleRequestedContinuations(): void {
		if (!this.hasPendingContinuation() || this.continuationDrain) return;
		if (this.currentState === "closed" || this.currentState === "closing") {
			this.rejectContinuationWaiters(sessionClosedError());
			return;
		}
		if (this.currentState !== "idle") return;
		this.continuationDrain = this.drainRequestedContinuations();
		void this.continuationDrain.then(() => {
			this.continuationDrain = undefined;
			if (this.hasPendingContinuation()) this.scheduleRequestedContinuations();
		});
	}

	private resolveActiveTurnContinuationWaiters(): void {
		for (const waiter of this.activeTurnContinuationWaiters.splice(0)) waiter.resolve();
	}

	private rejectActiveTurnContinuationWaiters(error: unknown): void {
		for (const waiter of this.activeTurnContinuationWaiters.splice(0)) waiter.reject(error);
	}

	private rejectContinuationWaiters(error: unknown): void {
		this.emptyContinuationRequested = false;
		this.continuationContext.length = 0;
		for (const waiter of this.continuationContextWaiters.splice(0)) waiter.reject(error);
		for (const waiter of this.emptyContinuationWaiters.splice(0)) waiter.reject(error);
	}
}

interface ContinuationWaiter {
	resolve(): void;
	reject(error: unknown): void;
}

function continuationCancelledError(): KernelError {
	return new KernelError(KERNEL_ERROR_CODES.TURN_INTERRUPTED, "Pending continuation was cancelled");
}

async function waitForTurnRelease(turn: Promise<SessionSendResult>, signal?: AbortSignal): Promise<void> {
	if (!signal) {
		await turn.then(
			() => undefined,
			() => undefined,
		);
		return;
	}
	signal.throwIfAborted();
	await new Promise<void>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		void turn
			.then(
				() => resolve(),
				() => resolve(),
			)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}

class MutableTurnSessionIdentity implements TurnSessionIdentity {
	private currentSessionId: string;

	constructor(sessionId: string) {
		this.currentSessionId = sessionId;
	}

	get sessionId(): string {
		return this.currentSessionId;
	}

	transition(sessionId: string): void {
		if (!sessionId) throw new Error("Conversation continuation requires a target session ID");
		this.currentSessionId = sessionId;
	}
}

export async function createAgentSession(options: CreateAgentSessionOptions): Promise<AgentSession> {
	return AgentSession.create(options);
}

export async function resumeAgentSession(options: CreateAgentSessionOptions): Promise<AgentSession> {
	return AgentSession.resume(options);
}
