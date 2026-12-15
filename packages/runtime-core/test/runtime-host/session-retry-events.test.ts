import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/contracts.js";
import type { RuntimeSessionEventStream } from "../../src/runtime-host/session-ports.js";
import { DeferredRuntimeRetryEventStream } from "../../src/runtime-host/session-retry.js";

class TestEventStream implements RuntimeSessionEventStream {
	private readonly listeners = new Set<(event: SessionEvent) => void>();

	subscribe(handler: (event: SessionEvent) => void): () => void {
		this.listeners.add(handler);
		return () => this.listeners.delete(handler);
	}

	emit(event: SessionEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}

describe("DeferredRuntimeRetryEventStream", () => {
	it("holds failed attempt terminal events until retries are exhausted", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source);
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));

		source.emit(errorEvent("first failure", "error-1"));
		source.emit(lifecycle("agent_end", "end-1"));
		expect(observed).toEqual([]);

		stream.emitRetry({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 2_000,
			errorMessage: "first failure",
			failure: { code: "AI_RATE_LIMITED", message: "first failure", retryable: true, origin: "provider" },
		});
		source.emit(lifecycle("agent_start", "start-2"));
		source.emit(errorEvent("final failure", "error-2"));
		source.emit(lifecycle("agent_end", "end-2"));
		stream.emitRetry({
			type: "auto_retry_end",
			success: false,
			attempt: 1,
			finalError: "final failure",
			failure: { code: "AI_RATE_LIMITED", message: "final failure", retryable: true, origin: "provider" },
		});

		expect(observed.map(eventName)).toEqual(["retry.start", "agent_start", "retry.end"]);
		expect(stream.flushPendingError()).toBe(true);
		expect(observed.map(eventName)).toEqual(["retry.start", "agent_start", "retry.end", "error", "agent_end"]);
		expect(observed.at(-2)).toMatchObject({ type: "error", retryAttempts: 1 });
	});

	it("drops the held error and failed lifecycle after a successful retry", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source);
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));

		source.emit(errorEvent("temporary failure", "error-1"));
		source.emit(lifecycle("agent_end", "end-1"));
		stream.emitRetry({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 2_000,
			errorMessage: "temporary failure",
		});
		source.emit(lifecycle("agent_start", "start-2"));
		source.emit(assistantFinal());
		source.emit(lifecycle("agent_end", "end-2"));
		stream.emitRetry({ type: "auto_retry_end", success: true, attempt: 1 });

		expect(observed.map(eventName)).toEqual(["retry.start", "agent_start", "done", "agent_end", "retry.end"]);
		expect(stream.flushPendingError()).toBe(false);
	});
});

function turnStarted(turnId: string): SessionEvent {
	return { ...base(`${turnId}-started`), type: "conversation.turn.started", turnId };
}

function emitFailedTurn(source: TestEventStream, turnId: string): void {
	source.emit(turnStarted(turnId));
	source.emit({ ...errorEvent("502 upstream_protocol_error", `${turnId}-error`), turnId } as SessionEvent);
	source.emit({
		...base(`${turnId}-failed`),
		type: "conversation.turn.failed",
		turnId,
		error: { code: "TRANSPORT_FAILED", message: "502", retryable: true, origin: "provider" },
	});
	source.emit({ ...lifecycle("agent_end", `${turnId}-end`), turnId } as SessionEvent);
}

function base(eventId: string) {
	return {
		schemaVersion: 1 as const,
		sessionId: "session-1",
		eventId,
		timestamp: 1,
		source: "runtime-core" as const,
	};
}

function errorEvent(message: string, eventId: string): SessionEvent {
	return {
		...base(eventId),
		type: "error",
		error: { code: "TRANSPORT_FAILED", message, retryable: true, origin: "provider" },
	};
}

function lifecycle(
	phase: Extract<SessionEvent, { type: "session.lifecycle" }>["phase"],
	eventId: string,
): SessionEvent {
	return { ...base(eventId), type: "session.lifecycle", phase };
}

function assistantFinal(): SessionEvent {
	return {
		...base("final-2"),
		channel: "assistant",
		source: "agent",
		modelCallIndex: 0,
		type: "done",
		reason: "stop",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "recovered" }],
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		},
	};
}

function eventName(event: SessionEvent): string {
	return event.type === "session.lifecycle" ? event.phase : event.type;
}

/**
 * 某次重试在写出自己的 agent_end 之前就抛错（session.retry() 被 sessionBusy /
 * turnPersistence 拒绝）时：auto_retry_start 已经把上一次尝试的 pendingAgentEnd
 * 清空，若 flushPendingError 只补 error 不补 agent_end，宿主的 running 就永远
 * 落不回 false。
 */
describe("DeferredRuntimeRetryEventStream 重试尝试抛错", () => {
	it("放行扣住的 error 时补出终结用的 agent_end", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source);
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));

		// 第一次尝试失败：error + agent_end 被扣住
		source.emit(errorEvent("503 auth_unavailable", "error-1"));
		source.emit(lifecycle("agent_end", "end-1"));
		// 退避开始：pendingAgentEnd 被清掉
		stream.emitRetry({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 1_000,
			errorMessage: "503 auth_unavailable",
		});
		// 这次重试在开 turn 之前就抛了：既没有 agent_start，也没有 agent_end
		stream.emitRetry({
			type: "auto_retry_end",
			success: false,
			attempt: 1,
			finalError: "Session is busy",
		});

		expect(stream.flushPendingError()).toBe(true);
		expect(observed.map(eventName)).toContain("agent_end");
	});
});

describe("DeferredRuntimeRetryEventStream 失败 Turn 被接管", () => {
	it("接管 Turn 开始时先通知协调器，再只放行失败 error，最后放出接管 Turn", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source, { deferOnlyWhileActive: true });
		const observed: string[] = [];
		stream.subscribe((event) => observed.push(eventName(event)));
		stream.onSupersede(() => observed.push("supersede"));
		const release = stream.enterDeferral();

		emitFailedTurn(source, "turn-a");
		source.emit(turnStarted("turn-c"));

		expect(observed).toEqual([
			"conversation.turn.started",
			"conversation.turn.failed",
			"supersede",
			"error",
			"conversation.turn.started",
		]);
		expect(stream.isFailureSuperseded("turn-a")).toBe(true);
		expect(stream.isFailureSuperseded("turn-c")).toBe(false);
		release();
		expect(observed).not.toContain("agent_end");
	});

	it("重试自己启动的 Turn 不算接管", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source, { deferOnlyWhileActive: true });
		const observed: string[] = [];
		stream.subscribe((event) => observed.push(eventName(event)));
		stream.onSupersede(() => observed.push("supersede"));
		const release = stream.enterDeferral();

		emitFailedTurn(source, "turn-a");
		stream.expectRetryTurn();
		source.emit(turnStarted("turn-r"));

		// 失败 error 仍被扣住，等待重试结果决定是否放行。
		expect(observed).toEqual(["conversation.turn.started", "conversation.turn.failed", "conversation.turn.started"]);
		release();
	});

	it("另一个 Turn 运行时放行扣住的失败也不补发 agent_end", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source, { deferOnlyWhileActive: true });
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));
		const release = stream.enterDeferral();

		emitFailedTurn(source, "turn-a");
		// 重试已标记启动，但开始的却是别处的 Turn（session.retry() 随后被 sessionBusy 拒绝）。
		stream.expectRetryTurn();
		source.emit(turnStarted("turn-c"));
		stream.endRetryAttempt();

		expect(stream.flushPendingError()).toBe(true);
		expect(observed.map(eventName)).toEqual([
			"conversation.turn.started",
			"conversation.turn.failed",
			"conversation.turn.started",
			"error",
		]);
		release();
		expect(observed.some((event) => eventName(event) === "agent_end")).toBe(false);
	});

	it("没有其他 Turn 运行时合成的 agent_end 带上失败 Turn 的身份", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source, { deferOnlyWhileActive: true });
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));
		const release = stream.enterDeferral();

		emitFailedTurn(source, "turn-a");
		stream.emitRetry({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: "x" });
		expect(stream.flushPendingError()).toBe(true);

		expect(observed.at(-1)).toMatchObject({ type: "session.lifecycle", phase: "agent_end", turnId: "turn-a" });
		release();
	});
});

describe("DeferredRuntimeRetryEventStream deferOnlyWhileActive", () => {
	it("未进入暂扣作用域时直接透传 error 与 agent_end", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source, { deferOnlyWhileActive: true });
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));

		source.emit(errorEvent("502 upstream_connect_failed", "error-1"));
		source.emit(lifecycle("agent_end", "end-1"));

		expect(observed.map(eventName)).toEqual(["error", "agent_end"]);
	});

	it("嵌套作用域仅在最外层释放时兜底放行未处理的 error 与 agent_end", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source, { deferOnlyWhileActive: true });
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));

		const releaseOuter = stream.enterDeferral();
		const releaseInner = stream.enterDeferral();

		source.emit(errorEvent("502 upstream_connect_failed", "error-1"));
		source.emit(lifecycle("agent_end", "end-1"));
		expect(observed).toEqual([]);

		releaseInner();
		expect(observed).toEqual([]);

		releaseOuter();
		releaseOuter(); // 幂等释放不重复广播
		expect(observed.map(eventName)).toEqual(["error", "agent_end"]);
	});

	it("releasePendingLifecycle 只补放扣住的 agent_end 而不补放废弃的 error", () => {
		const source = new TestEventStream();
		const stream = new DeferredRuntimeRetryEventStream("session-1", source, { deferOnlyWhileActive: true });
		const observed: SessionEvent[] = [];
		stream.subscribe((event) => observed.push(event));

		const release = stream.enterDeferral();
		source.emit(errorEvent("transient", "error-1"));
		source.emit(lifecycle("agent_end", "end-1"));

		expect(stream.releasePendingLifecycle()).toBe(true);
		release();
		expect(observed.map(eventName)).toEqual(["agent_end"]);
	});
});
