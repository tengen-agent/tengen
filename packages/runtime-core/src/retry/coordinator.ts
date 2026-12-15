import type { RuntimeFailure } from "../failure-contract.js";
import { runtimeFailureFromError } from "../failure-projection.js";
import type { RuntimeObservationContext, RuntimeObservationPublisher } from "../observation/index.js";
import type {
	RuntimeRetryDelay,
	RuntimeRetryStop,
	RuntimeTurnRetryController,
	RuntimeTurnRetryEvent,
	RuntimeTurnRetryPolicy,
	RuntimeTurnRetryStopReason,
} from "./contracts.js";
import { RUNTIME_TURN_RETRY_ISSUE_OBSERVATION, RUNTIME_TURN_RETRY_LIFECYCLE_OBSERVATION } from "./observations.js";

/** 另一个 Turn 接管 Session 时用于中止退避的 abort reason；与用户取消区分开。 */
const RETRY_SUPERSEDED_REASON = "Retry superseded by another Turn";

type RetryStopReason = "cancelled" | "superseded";

export interface RuntimeTurnRetryCoordinatorOptions {
	readonly policy: RuntimeTurnRetryPolicy;
	readonly emit?: (event: RuntimeTurnRetryEvent) => void;
	readonly observationPublisher?: RuntimeObservationPublisher;
	readonly observationContext?: RuntimeObservationContext;
	readonly delay?: RuntimeRetryDelay;
}

/** Owns the retry operation state for one Session-facing control surface. */
export class RuntimeTurnRetryCoordinator implements RuntimeTurnRetryController {
	private readonly activeOperations = new Set<AbortController>();
	private readonly delay: RuntimeRetryDelay;
	private retryOwner: AbortController | undefined;
	private attempt = 0;
	/** 已宣告过 auto_retry_end 的操作，避免接管宣告与循环收尾重复发出。 */
	private readonly announcedStops = new WeakSet<AbortController>();

	constructor(private readonly options: RuntimeTurnRetryCoordinatorOptions) {
		this.delay = options.delay ?? new AbortableRuntimeRetryDelay();
	}

	get retryAttempt(): number {
		return this.attempt;
	}

	get isRetrying(): boolean {
		return this.attempt > 0;
	}

	setAutoRetryEnabled(enabled: boolean): void {
		this.options.policy.setEnabled?.(enabled);
	}

	abortRetry(): void {
		for (const operation of this.activeOperations) operation.abort("Retry cancelled");
	}

	/**
	 * 另一个 Turn 已接管 Session（后台续跑、用户新消息）时放弃当前重试所有者的退避，
	 * 并同步宣告重试结束，让宿主先看到重试终结、再看到接管 Turn 的事件。
	 * 只影响重试所有者；接管 Turn 自身的操作仍保有自己的重试能力。
	 */
	supersedeRetry(): void {
		const owner = this.retryOwner;
		if (!owner || owner.signal.aborted) return;
		owner.abort(RETRY_SUPERSEDED_REASON);
		this.announceStopped(owner, this.attempt, "superseded");
	}

	async run<T>(
		executeInitial: () => Promise<T>,
		executeRetry: () => Promise<T>,
		readFailure: (result: T) => RuntimeFailure | undefined,
		isSuperseded?: (result: T) => boolean,
		onPolicyStop?: (stop: RuntimeRetryStop) => void,
	): Promise<T> {
		const operation = new AbortController();
		this.activeOperations.add(operation);
		let completedRetries = 0;
		try {
			let result = await executeInitial();
			let failure = readFailure(result);
			while (failure && !operation.signal.aborted) {
				// 失败之后已有其他 Turn 接管：再重跑失败 Turn 只会被拒或产生重复回复。
				if (isSuperseded?.(result)) return this.finishStopped(operation, result, completedRetries, "superseded");
				const decision = this.options.policy.decide({ failure, completedRetries });
				if (decision.action === "stop") {
					const stop = { retryStopReason: decision.reason, retryAttempts: completedRetries };
					failure = { ...failure, details: { ...failure.details, ...stop } };
					onPolicyStop?.(stop);
					if (failure.retryable && decision.reason !== "disabled") {
						this.recordIssue(decision.reason, completedRetries, failure);
					}
					break;
				}
				if (this.retryOwner && this.retryOwner !== operation) {
					this.recordIssue("concurrent-owner", completedRetries, failure);
					break;
				}

				this.retryOwner = operation;
				this.attempt = decision.attempt;
				this.options.emit?.({
					type: "auto_retry_start",
					attempt: decision.attempt,
					maxAttempts: decision.maxAttempts,
					delayMs: decision.delayMs,
					errorMessage: failure.message,
					failure,
				});
				this.options.observationPublisher?.record(
					RUNTIME_TURN_RETRY_LIFECYCLE_OBSERVATION,
					{
						phase: "scheduled",
						attempt: decision.attempt,
						maxAttempts: decision.maxAttempts,
						delayMs: decision.delayMs,
						failureCode: failure.code,
						failureOrigin: failure.origin,
					},
					this.options.observationContext,
				);
				if (operation.signal.aborted) return this.finishStopped(operation, result, decision.attempt);
				try {
					await this.delay.wait(decision.delayMs, operation.signal);
					operation.signal.throwIfAborted();
					if (isSuperseded?.(result)) {
						return this.finishStopped(operation, result, decision.attempt, "superseded");
					}
					result = await executeRetry();
					completedRetries = decision.attempt;
				} catch (error) {
					if (operation.signal.aborted) return this.finishStopped(operation, result, decision.attempt);
					this.recordIssue("retry-execution-failed", decision.attempt, retryExecutionFailure(error));
					this.emitRetryEnd(false, error, decision.attempt);
					throw error;
				}
				failure = readFailure(result);
			}
			if (operation.signal.aborted) return this.finishStopped(operation, result, completedRetries);
			if (completedRetries > 0) {
				this.options.emit?.({
					type: "auto_retry_end",
					success: failure === undefined,
					attempt: completedRetries,
					...(failure ? { finalError: failure.message, failure } : {}),
				});
				if (!failure) {
					this.options.observationPublisher?.record(
						RUNTIME_TURN_RETRY_LIFECYCLE_OBSERVATION,
						{ phase: "completed", attempt: completedRetries },
						this.options.observationContext,
					);
				}
			}
			return result;
		} finally {
			this.activeOperations.delete(operation);
			if (this.retryOwner === operation) {
				this.retryOwner = undefined;
				this.attempt = 0;
			}
		}
	}

	private finishStopped<T>(
		operation: AbortController,
		result: T,
		attempt: number,
		reason: RetryStopReason = operation.signal.reason === RETRY_SUPERSEDED_REASON ? "superseded" : "cancelled",
	): T {
		if (attempt > 0) this.announceStopped(operation, attempt, reason);
		return result;
	}

	private announceStopped(operation: AbortController, attempt: number, reason: RetryStopReason): void {
		if (this.announcedStops.has(operation)) return;
		this.announcedStops.add(operation);
		if (reason === "superseded") {
			this.emitRetryEnd(false, new Error(RETRY_SUPERSEDED_REASON), attempt, "RETRY_SUPERSEDED");
		} else {
			this.emitRetryEnd(false, new Error("Retry cancelled"), attempt, "RETRY_CANCELLED");
		}
		this.options.observationPublisher?.record(
			RUNTIME_TURN_RETRY_LIFECYCLE_OBSERVATION,
			reason === "superseded" ? { phase: "cancelled", attempt, reason } : { phase: "cancelled", attempt },
			this.options.observationContext,
		);
	}

	private emitRetryEnd(success: boolean, error: unknown, attempt: number, code?: string): void {
		this.options.emit?.({
			type: "auto_retry_end",
			success,
			attempt,
			finalError: error instanceof Error ? error.message : String(error),
			failure: runtimeFailureFromError(error, code ? { code } : undefined),
		});
	}

	private recordIssue(reason: Parameters<typeof issuePayload>[0], attempt: number, failure?: RuntimeFailure): void {
		this.options.observationPublisher?.record(
			RUNTIME_TURN_RETRY_ISSUE_OBSERVATION,
			issuePayload(reason, attempt, failure),
			this.options.observationContext,
		);
	}
}

export class AbortableRuntimeRetryDelay implements RuntimeRetryDelay {
	wait(delayMs: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			if (signal.aborted) {
				reject(signal.reason);
				return;
			}
			const handleAbort = (): void => {
				clearTimeout(timeout);
				signal.removeEventListener("abort", handleAbort);
				reject(signal.reason);
			};
			const timeout = setTimeout(() => {
				signal.removeEventListener("abort", handleAbort);
				resolve();
			}, delayMs);
			signal.addEventListener("abort", handleAbort, { once: true });
		});
	}
}

/** 保留内核错误码（如 session_busy），让重试执行失败的观测可以直接定位原因。 */
function retryExecutionFailure(error: unknown): RuntimeFailure {
	const code =
		typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
			? error.code
			: undefined;
	return runtimeFailureFromError(error, code ? { code } : {});
}

function issuePayload(
	reason: "concurrent-owner" | "retry-execution-failed" | RuntimeTurnRetryStopReason,
	attempt: number,
	failure?: RuntimeFailure,
) {
	return {
		reason,
		attempt,
		...(failure ? { failureCode: failure.code, failureOrigin: failure.origin } : {}),
	};
}
