import type { ErrorEvent, RuntimeTurnPromptOutcome, SessionEvent } from "../contracts.js";
import { type RuntimeFailure, readRuntimeFailure } from "../failure-contract.js";
import type { RuntimeObservationPublisher } from "../observation/index.js";
import {
	type RuntimeRetryStop,
	RuntimeTurnRetryCoordinator,
	type RuntimeTurnRetryEvent,
	type RuntimeTurnRetryPolicy,
} from "../retry/index.js";
import type { RuntimeSession } from "./kernel-runtime-session-backend.js";
import type { RuntimeHostSessionAssembly } from "./session-backend.js";
import { mapRuntimeSessionObservationEvent } from "./session-events.js";
import type { RuntimeSessionEventStream, RuntimeTurnPrompt } from "./session-ports.js";

export interface RuntimeHostSessionRetryOptions {
	readonly policy: RuntimeTurnRetryPolicy;
	readonly readFailure: (result: unknown) => RuntimeFailure | undefined;
	readonly observationPublisher?: RuntimeObservationPublisher;
}

export interface DeferredRuntimeRetryEventStreamOptions {
	/**
	 * 仅在存在活动的托管重试作用域（`enterDeferral()` 尚未释放）时暂扣 error / agent_end。
	 * 不经 `withRuntimeHostSessionRetry` 启动的回合（如队列立即发送、恢复队列、后台续跑）
	 * 不会调用 `flushPendingError()`，必须直接放行终结事件，避免宿主 running 态永久卡住。
	 */
	readonly deferOnlyWhileActive?: boolean;
}

type RuntimeErrorEvent = ErrorEvent;
type RuntimeAgentEndEvent = Extract<SessionEvent, { readonly type: "session.lifecycle" }>;

/**
 * Adds product-neutral retry coordination to a standard Runtime Session assembly.
 * Product code supplies only failure projection and policy; Runtime owns operation
 * state, cancellation and host event ordering.
 */
export function withRuntimeHostSessionRetry(
	session: RuntimeSession,
	assembly: RuntimeHostSessionAssembly,
	options: RuntimeHostSessionRetryOptions,
): RuntimeHostSessionAssembly {
	const sessionId = assembly.lifecycle.sessionId;
	const events = new DeferredRuntimeRetryEventStream(sessionId, assembly.corePorts.eventStream, {
		deferOnlyWhileActive: true,
	});
	const retry = new RuntimeTurnRetryCoordinator({
		policy: options.policy,
		emit: (event) => events.emitRetry(event),
		observationPublisher: options.observationPublisher,
		observationContext: { sessionId },
	});
	const stopSupersedeListener = events.onSupersede(() => retry.supersedeRetry());
	const executeRetry = async (): Promise<unknown> => {
		events.expectRetryTurn();
		try {
			return await session.retry();
		} finally {
			events.endRetryAttempt();
		}
	};
	const isSuperseded = (result: unknown): boolean => events.isFailureSuperseded(readResultTurnId(result));
	const run = async (execute: () => Promise<unknown>): Promise<unknown> => {
		const release = events.enterDeferral();
		// 仅当前操作持有策略结果；并发排队回执不能继承另一个 Turn 的停止原因。
		let stop: RuntimeRetryStop | undefined;
		try {
			const result = await retry.run(execute, executeRetry, options.readFailure, isSuperseded, (decision) => {
				stop = decision;
			});
			if (isPromptReceipt(result)) return result;
			const failure = options.readFailure(result);
			if (failure) {
				events.flushPendingError(stop);
				if (stop && result && typeof result === "object" && "error" in result) {
					return { ...result, error: withRetryStop(failure, stop) };
				}
			} else events.releasePendingLifecycle();
			return result;
		} catch (error) {
			if (!events.flushPendingError()) throw error;
			return undefined;
		} finally {
			release();
		}
	};
	const lifecycle = assembly.lifecycle;

	return {
		...assembly,
		lifecycle: {
			...lifecycle,
			dispose: async () => {
				retry.abortRetry();
				stopSupersedeListener();
				events.dispose();
				await lifecycle.dispose();
			},
		},
		corePorts: {
			...assembly.corePorts,
			turnControl: {
				readActiveTurnId: () => assembly.corePorts.turnControl.readActiveTurnId?.(),
				requestStopAtCheckpoint: (turnId) => {
					const control = assembly.corePorts.turnControl;
					if (!control.requestStopAtCheckpoint) throw new Error("Session does not support checkpoint stop");
					const result = control.requestStopAtCheckpoint(turnId);
					// 退避时 Kernel 已空闲：停止同一回合的等待即可，不得取消接管它的新回合。
					if (result === "idle" && events.isPendingFailure(turnId)) {
						retry.abortRetry();
						return "requested";
					}
					// 只取消重试协调器的调度，不影响在途模型请求使用的 Turn signal。
					if (result === "requested" || result === "already_requested") retry.abortRetry();
					return result;
				},
				prompt: async (request: RuntimeTurnPrompt) => mapPromptOutcome(await run(() => session.prompt(request))),
				promptWhenAvailable: async (request: RuntimeTurnPrompt, signal?: AbortSignal) =>
					mapPromptOutcome(await run(() => session.promptWhenAvailable(request, signal))),
				continue: async () => {
					await run(() => session.continue());
				},
				retry: async () => {
					await run(() => session.retry());
				},
				abort: async () => {
					retry.abortRetry();
					await session.abort();
				},
			},
			eventStream: events,
		},
	};
}

/** 记住被接管失败 Turn 的上限；Kernel 串行执行 Turn，只需覆盖最近几次失败。 */
const SUPERSEDED_TURN_MEMORY = 16;

/**
 * Holds failed-attempt terminal events until the retry operation settles.
 *
 * Kernel 每个 Session 同时只运行一个 Turn。失败 Turn 的终结事件被暂扣期间，
 * 如果另一个 Turn（后台续跑、用户新消息）先开始，失败 Turn 就被「接管」：
 * 此时立即放行它的 error，丢弃它的 agent_end，并通知重试协调器放弃重跑。
 * 失败 Turn 的 agent_end 永远不能在接管 Turn 运行期间放出，否则宿主会把正在
 * 运行的会话标成已结束。
 */
export class DeferredRuntimeRetryEventStream implements RuntimeSessionEventStream {
	private readonly listeners = new Set<(event: SessionEvent) => void>();
	private readonly supersedeListeners = new Set<() => void>();
	private readonly unsubscribe: () => void;
	private readonly deferOnlyWhileActive: boolean;
	private deferralDepth = 0;
	private pendingError: RuntimeErrorEvent | undefined;
	/** 暂扣 error 所属的 Turn；error 自身缺少 turnId 时取暂扣那一刻正在运行的 Turn。 */
	private pendingErrorTurnId: string | undefined;
	private pendingAgentEnd: RuntimeAgentEndEvent | undefined;
	private retryAttempts = 0;
	/** 由 `conversation.turn.*` 维护的当前运行 Turn；Kernel 保证同一时刻至多一个。 */
	private liveTurnId: string | undefined;
	/** 重试协调器正在启动重试 Turn：下一个开始的 Turn 属于重试本身，而不是接管者。 */
	private awaitingRetryTurn = false;
	private readonly supersededTurnIds = new Set<string>();

	constructor(
		private readonly sessionId: string,
		source: RuntimeSessionEventStream,
		options: DeferredRuntimeRetryEventStreamOptions = {},
	) {
		this.deferOnlyWhileActive = options.deferOnlyWhileActive === true;
		this.unsubscribe = source.subscribe((event) => this.accept(event));
	}

	subscribe(handler: (event: SessionEvent) => void): () => void {
		this.listeners.add(handler);
		return () => this.listeners.delete(handler);
	}

	/** 失败 Turn 被其他 Turn 接管时同步通知；在接管 Turn 的事件放出之前调用。 */
	onSupersede(listener: () => void): () => void {
		this.supersedeListeners.add(listener);
		return () => this.supersedeListeners.delete(listener);
	}

	/** 标记即将由重试协调器启动重试 Turn。 */
	expectRetryTurn(): void {
		// retry.start 仅表示进入退避，实际调用 session.retry 时才计次。
		this.retryAttempts += 1;
		this.awaitingRetryTurn = true;
	}

	/** 重试尝试已返回或抛错；之后开始的 Turn 不再视为重试本身。 */
	endRetryAttempt(): void {
		this.awaitingRetryTurn = false;
	}

	/**
	 * 失败 Turn 之后是否已有其他 Turn 接管 Session。重试协调器拿到失败结果或退避
	 * 结束时，失败 Turn 已经终结、重试 Turn 尚未开始，此时仍在运行的 Turn 一定来自
	 * 别处；已经跑完的接管 Turn 由接管时记下的失败 Turn 识别。
	 */
	isFailureSuperseded(turnId: string | undefined): boolean {
		if (this.liveTurnId !== undefined && this.liveTurnId !== turnId) return true;
		return turnId !== undefined && this.supersededTurnIds.has(turnId);
	}

	isPendingFailure(turnId: string): boolean {
		return this.liveTurnId === undefined && this.pendingErrorTurnId === turnId;
	}

	/**
	 * 开启一段受控暂扣作用域；支持并发嵌套计数。最外层释放时若仍有未放行的
	 * error/agent_end，立即兜底放行，避免无托管者时永久吞掉回合终结事件。
	 */
	enterDeferral(): () => void {
		this.deferralDepth += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.deferralDepth = Math.max(0, this.deferralDepth - 1);
			if (!this.deferOnlyWhileActive || this.deferralDepth > 0) return;
			if (this.pendingError) {
				this.flushPendingError();
				return;
			}
			this.releasePendingLifecycle();
		};
	}

	emitRetry(event: RuntimeTurnRetryEvent): void {
		if (event.type === "auto_retry_start") {
			this.pendingAgentEnd = undefined;
			this.broadcast(
				mapRuntimeSessionObservationEvent(this.sessionId, {
					type: "retry.start",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
					...(event.failure ? { failure: event.failure } : {}),
					source: "agent",
				}),
			);
			return;
		}
		if (event.success) this.clearPendingError();
		else if (event.failure?.code !== "RETRY_CANCELLED" && event.failure?.code !== "RETRY_SUPERSEDED") {
			this.retryAttempts = event.attempt;
		}
		this.broadcast(
			mapRuntimeSessionObservationEvent(this.sessionId, {
				type: "retry.end",
				success: event.success,
				attempt: event.attempt,
				finalError: event.finalError,
				...(event.failure ? { failure: event.failure } : {}),
				source: "agent",
			}),
		);
	}

	clearPendingError(): void {
		this.pendingError = undefined;
		this.pendingErrorTurnId = undefined;
		this.pendingAgentEnd = undefined;
		this.retryAttempts = 0;
	}

	/**
	 * 托管回合以非失败结果收尾时清理暂扣状态；若期间曾扣住 agent_end 且未被
	 * 后续成功/取消生命周期替代，必须补放出来，避免宿主 running 落不回 false。
	 * 已有其他 Turn 接管时不补放：接管 Turn 自己的 agent_end 负责收尾。
	 */
	releasePendingLifecycle(): boolean {
		const pendingAgentEnd = this.pendingAgentEnd;
		const superseded = this.hasSupersedingTurn();
		this.clearPendingError();
		if (!pendingAgentEnd || superseded) return false;
		this.broadcast(pendingAgentEnd);
		return true;
	}

	/**
	 * 扣住的 error 一旦放行，回合就必须同时终结。持有的 agent_end 可能缺席：
	 * `auto_retry_start` 会清掉上一次尝试的 agent_end，而这一次尝试可能在开出
	 * 自己的 turn 之前就抛错（session.retry() 被 sessionBusy / turnPersistence
	 * 拒绝）。缺席时补一个合成的 agent_end，否则宿主的 running 永远落不回 false，
	 * 渲染端停在「处理中」，而 kernel Session 已经 idle、停止按钮的 cancel()
	 * 直接早退，用户再没有任何手段脱身。
	 *
	 * 例外：另一个 Turn 已在运行时，失败 Turn 的 agent_end（无论暂扣的还是合成的）
	 * 都已过时，放出去会把正在运行的接管 Turn 标成已结束，因此只放行 error。
	 */
	flushPendingError(stop?: RuntimeRetryStop): boolean {
		const pending = this.pendingError;
		if (!pending) return false;
		const pendingAgentEnd = this.pendingAgentEnd;
		const retryAttempts = stop?.retryAttempts ?? this.retryAttempts;
		const failedTurnId = this.pendingErrorTurnId;
		const superseded = this.hasSupersedingTurn();
		this.clearPendingError();
		this.broadcast({ ...pending, error: withRetryStop(pending.error, stop), retryAttempts });
		if (!superseded) this.broadcast(pendingAgentEnd ?? this.syntheticAgentEnd(failedTurnId));
		return true;
	}

	private syntheticAgentEnd(turnId: string | undefined): SessionEvent {
		return mapRuntimeSessionObservationEvent(
			this.sessionId,
			{ type: "lifecycle", phase: "agent_end", source: "runtime-core" },
			undefined,
			turnId ? { turnId } : undefined,
		);
	}

	dispose(): void {
		this.unsubscribe();
		this.listeners.clear();
		this.supersedeListeners.clear();
		this.deferralDepth = 0;
		this.awaitingRetryTurn = false;
		this.clearPendingError();
	}

	private accept(event: SessionEvent): void {
		if (event.channel !== "assistant" && event.type === "conversation.turn.started") {
			this.acceptTurnStarted(event.turnId);
			this.broadcast(event);
			return;
		}
		if (
			event.channel !== "assistant" &&
			(event.type === "conversation.turn.completed" ||
				event.type === "conversation.turn.cancelled" ||
				event.type === "conversation.turn.failed") &&
			event.turnId === this.liveTurnId
		) {
			this.liveTurnId = undefined;
		}
		if (this.deferOnlyWhileActive && this.deferralDepth === 0) {
			this.broadcast(event);
			return;
		}
		if (event.channel !== "assistant" && event.type === "error") {
			this.pendingError = event;
			this.pendingErrorTurnId = event.turnId ?? this.liveTurnId;
			return;
		}
		if (event.type === "session.lifecycle" && event.phase === "agent_end" && this.pendingError) {
			this.pendingAgentEnd = event;
			return;
		}
		if (event.channel === "assistant" && event.type === "done") {
			this.clearPendingError();
		}
		if (event.type === "session.lifecycle" && event.phase === "aborted") {
			this.clearPendingError();
		}
		this.broadcast(event);
	}

	/**
	 * 非重试发起的 Turn 在失败 Turn 的终结事件仍被暂扣时开始，就是接管：先让重试
	 * 协调器宣告重试结束，再放行失败 Turn 的 error（不带 agent_end），最后才放出
	 * 接管 Turn 的开始事件，保证宿主看到的顺序与真实因果一致。
	 */
	private acceptTurnStarted(turnId: string): void {
		const retryTurn = this.awaitingRetryTurn;
		this.awaitingRetryTurn = false;
		this.liveTurnId = turnId;
		if (retryTurn || !this.pendingError) return;
		const failedTurnId = this.pendingErrorTurnId;
		if (failedTurnId === turnId) return;
		if (failedTurnId) this.rememberSuperseded(failedTurnId);
		for (const listener of this.supersedeListeners) listener();
		this.flushPendingError();
	}

	private rememberSuperseded(turnId: string): void {
		this.supersededTurnIds.add(turnId);
		if (this.supersededTurnIds.size <= SUPERSEDED_TURN_MEMORY) return;
		const oldest = this.supersededTurnIds.values().next().value;
		if (oldest !== undefined) this.supersededTurnIds.delete(oldest);
	}

	private hasSupersedingTurn(): boolean {
		return this.liveTurnId !== undefined && this.liveTurnId !== this.pendingErrorTurnId;
	}

	private broadcast(event: SessionEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}

function readResultTurnId(result: unknown): string | undefined {
	if (typeof result !== "object" || result === null || !("turnId" in result)) return undefined;
	return typeof result.turnId === "string" ? result.turnId : undefined;
}

function isPromptReceipt(result: unknown): result is { status: "queued" | "handled" } {
	return (
		typeof result === "object" &&
		result !== null &&
		"status" in result &&
		((result as { status: unknown }).status === "queued" || (result as { status: unknown }).status === "handled")
	);
}

function withRetryStop(error: RuntimeFailure, stop?: RuntimeRetryStop): RuntimeFailure {
	return stop ? { ...error, details: { ...error.details, ...stop } } : error;
}

function mapPromptOutcome(result: unknown): RuntimeTurnPromptOutcome {
	if (typeof result === "object" && result !== null && "status" in result) {
		const { status } = result as { status: unknown };
		if (status === "queued") {
			const receipt = result as { pendingCount?: unknown; id?: unknown };
			return {
				status: "queued",
				pendingCount: typeof receipt.pendingCount === "number" ? receipt.pendingCount : undefined,
				queueItemId: typeof receipt.id === "string" ? receipt.id : undefined,
			};
		}
		if (status === "handled") return { status: "handled" };
		if (status === "completed" || status === "cancelled" || status === "failed") {
			const candidate = result as { error?: unknown; turnId?: unknown };
			const error = readRuntimeFailure(candidate.error);
			return {
				status,
				...(error ? { error } : {}),
				...(typeof candidate.turnId === "string" ? { turnId: candidate.turnId } : {}),
			};
		}
	}
	return { status: "completed" };
}
