import { describe, expect, it, vi } from "vitest";
import type { RuntimeFailure } from "../../src/failure-contract.js";
import { createRuntimeObservationPublisher, type RuntimeObservationRecord } from "../../src/observation/index.js";
import {
	ConfigurableRuntimeTurnRetryPolicy,
	type RuntimeRetryDelay,
	RuntimeTurnRetryCoordinator,
	type RuntimeTurnRetryEvent,
} from "../../src/retry/index.js";

describe("RuntimeTurnRetryCoordinator", () => {
	it("retries with exponential backoff and publishes privacy-safe lifecycle observations", async () => {
		const events: RuntimeTurnRetryEvent[] = [];
		const records: RuntimeObservationRecord[] = [];
		const delays: number[] = [];
		const results = [failed("AI_RATE_LIMITED"), failed("AI_RATE_LIMITED"), { status: "completed" }];
		const execute = vi.fn(async () => results.shift());
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 2, baseDelayMs: 100 },
			events,
			delay: { wait: async (delayMs) => void delays.push(delayMs) },
			records,
		});

		await expect(coordinator.run(execute, execute, readFailure)).resolves.toEqual({ status: "completed" });

		expect(delays).toEqual([100, 200]);
		expect(events.map(({ type }) => type)).toEqual(["auto_retry_start", "auto_retry_start", "auto_retry_end"]);
		expect(records.map(({ token }) => token.id)).toEqual([
			"runtime.retry.lifecycle",
			"runtime.retry.lifecycle",
			"runtime.retry.lifecycle",
		]);
		expect(records[0]).toMatchObject({
			context: { sessionId: "session-1" },
			payload: { phase: "scheduled", failureCode: "AI_RATE_LIMITED", failureOrigin: "provider" },
		});
		expect(JSON.stringify(records)).not.toContain("provider response body");
	});

	it("treats Retry-After as a minimum and stops when it exceeds the configured ceiling", async () => {
		const records: RuntimeObservationRecord[] = [];
		const execute = vi.fn(async () => failed("AI_RATE_LIMITED", 5_000));
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 3, baseDelayMs: 100, maxDelayMs: 2_000 },
			delay: { wait: async () => expect.unreachable() },
			records,
		});

		await expect(coordinator.run(execute, execute, readFailure)).resolves.toMatchObject({ status: "failed" });
		expect(execute).toHaveBeenCalledOnce();
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			token: { id: "runtime.retry.issue", level: "warning" },
			payload: {
				reason: "retry-after-exceeds-max-delay",
				failureCode: "AI_RATE_LIMITED",
				failureOrigin: "provider",
			},
		});
	});

	it("cancels an active backoff without executing another Turn", async () => {
		let notifyWaiting: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			notifyWaiting = resolve;
		});
		const delay: RuntimeRetryDelay = {
			wait: (_delayMs, signal) =>
				new Promise((_resolve, reject) => {
					notifyWaiting?.();
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		};
		const events: RuntimeTurnRetryEvent[] = [];
		const executeInitial = vi.fn(async () => failed("TEMPORARY"));
		const executeRetry = vi.fn(async () => ({ status: "completed" }));
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 2, baseDelayMs: 1_000 },
			delay,
			events,
		});
		const run = coordinator.run(executeInitial, executeRetry, readFailure);
		await waiting;

		coordinator.abortRetry();

		await expect(run).resolves.toMatchObject({ status: "failed" });
		expect(executeRetry).not.toHaveBeenCalled();
		expect(events.at(-1)).toMatchObject({
			type: "auto_retry_end",
			success: false,
			failure: { code: "RETRY_CANCELLED" },
		});
		expect(coordinator.isRetrying).toBe(false);
	});

	it("allows only one failed operation to own Session retry state", async () => {
		let releaseDelay: (() => void) | undefined;
		let notifyWaiting: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			notifyWaiting = resolve;
		});
		const delay: RuntimeRetryDelay = {
			wait: () =>
				new Promise<void>((resolve) => {
					releaseDelay = resolve;
					notifyWaiting?.();
				}),
		};
		const records: RuntimeObservationRecord[] = [];
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
			delay,
			records,
		});
		const first = coordinator.run(
			async () => failed("FIRST"),
			async () => ({ status: "completed" }),
			readFailure,
		);
		await waiting;
		const secondRetry = vi.fn(async () => ({ status: "completed" }));

		await expect(coordinator.run(async () => failed("SECOND"), secondRetry, readFailure)).resolves.toMatchObject({
			status: "failed",
		});
		expect(secondRetry).not.toHaveBeenCalled();
		expect(records.some(({ payload }) => (payload as { reason?: string }).reason === "concurrent-owner")).toBe(true);

		releaseDelay?.();
		await expect(first).resolves.toEqual({ status: "completed" });
	});
});

describe("RuntimeTurnRetryCoordinator 被其他 Turn 接管", () => {
	it("接管时立即终止退避、只宣告一次结束，且不执行重试", async () => {
		let notifyWaiting: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			notifyWaiting = resolve;
		});
		const delay: RuntimeRetryDelay = {
			wait: (_delayMs, signal) =>
				new Promise((_resolve, reject) => {
					notifyWaiting?.();
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		};
		const events: RuntimeTurnRetryEvent[] = [];
		const records: RuntimeObservationRecord[] = [];
		const executeRetry = async () => ({ status: "completed" });
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 2, baseDelayMs: 1_000 },
			delay,
			events,
			records,
		});
		const run = coordinator.run(async () => failed("TEMPORARY"), executeRetry, readFailure);
		await waiting;

		coordinator.supersedeRetry();
		// 宣告必须同步发生，宿主才能在接管 Turn 的事件之前看到重试结束。
		expect(events.at(-1)).toMatchObject({ type: "auto_retry_end", failure: { code: "RETRY_SUPERSEDED" } });

		await expect(run).resolves.toMatchObject({ status: "failed" });
		expect(events.filter(({ type }) => type === "auto_retry_end")).toHaveLength(1);
		expect(records.at(-1)).toMatchObject({ payload: { phase: "cancelled", attempt: 1, reason: "superseded" } });
		expect(coordinator.isRetrying).toBe(false);
	});

	it("失败结果已被接管时不安排重试，也不发出重试事件", async () => {
		const events: RuntimeTurnRetryEvent[] = [];
		const executeRetry = async () => ({ status: "completed" });
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
			delay: { wait: async () => expect.unreachable() },
			events,
		});

		await expect(
			coordinator.run(
				async () => failed("TEMPORARY"),
				executeRetry,
				readFailure,
				() => true,
			),
		).resolves.toMatchObject({ status: "failed" });
		expect(events).toEqual([]);
	});

	it("退避结束时发现已被接管则放弃这次重试", async () => {
		let superseded = false;
		const events: RuntimeTurnRetryEvent[] = [];
		const executeRetry = async () => ({ status: "completed" });
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
			delay: {
				wait: async () => {
					superseded = true;
				},
			},
			events,
		});

		await expect(
			coordinator.run(
				async () => failed("TEMPORARY"),
				executeRetry,
				readFailure,
				() => superseded,
			),
		).resolves.toMatchObject({ status: "failed" });
		expect(events.map(({ type }) => type)).toEqual(["auto_retry_start", "auto_retry_end"]);
		expect(events.at(-1)).toMatchObject({ failure: { code: "RETRY_SUPERSEDED" } });
	});

	it("没有重试所有者时 supersedeRetry 不影响其他操作", async () => {
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
			delay: { wait: async () => undefined },
		});
		coordinator.supersedeRetry();
		const results = [failed("TEMPORARY"), { status: "completed" }];
		await expect(
			coordinator.run(
				async () => results.shift(),
				async () => results.shift(),
				readFailure,
			),
		).resolves.toEqual({ status: "completed" });
	});

	it("重试执行抛错时在观测中保留错误码", async () => {
		const records: RuntimeObservationRecord[] = [];
		const coordinator = createCoordinator({
			settings: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
			delay: { wait: async () => undefined },
			records,
		});
		const busy = Object.assign(new Error("Session already has an active turn"), { code: "session_busy" });

		await expect(
			coordinator.run(
				async () => failed("TEMPORARY"),
				async () => {
					throw busy;
				},
				readFailure,
			),
		).rejects.toBe(busy);
		expect(records.find(({ token }) => token.id === "runtime.retry.issue")).toMatchObject({
			payload: {
				reason: "retry-execution-failed",
				attempt: 1,
				failureCode: "session_busy",
				failureOrigin: "runtime",
			},
		});
		expect(JSON.stringify(records)).not.toContain("active turn");
	});
});

function createCoordinator(options: {
	readonly settings: {
		readonly enabled: boolean;
		readonly maxRetries: number;
		readonly baseDelayMs: number;
		readonly maxDelayMs?: number;
	};
	readonly delay: RuntimeRetryDelay;
	readonly events?: RuntimeTurnRetryEvent[];
	readonly records?: RuntimeObservationRecord[];
}) {
	return new RuntimeTurnRetryCoordinator({
		policy: new ConfigurableRuntimeTurnRetryPolicy({ readSettings: () => options.settings }),
		delay: options.delay,
		emit: (event) => options.events?.push(event),
		observationPublisher: options.records
			? createRuntimeObservationPublisher({ port: { record: (record) => void options.records?.push(record) } })
			: undefined,
		observationContext: { sessionId: "session-1" },
	});
}

function failed(code: string, retryAfterMs?: number) {
	return {
		status: "failed",
		error: {
			code,
			message: "provider response body must not enter observations",
			retryable: true,
			origin: "provider" as const,
			...(retryAfterMs === undefined ? {} : { details: { retryAfterMs } }),
		},
	};
}

function readFailure(value: unknown): RuntimeFailure | undefined {
	if (!value || typeof value !== "object" || !("error" in value)) return undefined;
	return value.error as RuntimeFailure;
}
