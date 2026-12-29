import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/contracts.js";
import {
	ConfigurableRuntimeTurnRetryPolicy,
	type RunningChangedReason,
	RuntimeHost,
	type RuntimeHostSessionAssembly,
	withRuntimeHostSessionRetry,
} from "../../src/index.js";
import type { RuntimeSession } from "../../src/runtime-host/kernel-runtime-session-backend.js";

/**
 * 自动重试的某一次尝试在开出自己的 turn 之前就抛错（session.retry() 被
 * sessionBusy / turnPersistence 拒绝）时，这一回合仍然必须终结：宿主要收到
 * agent_end 并把 running 落回 false，否则渲染端永远停在「处理中」，而此时
 * kernel Session 已经 idle，停止按钮的 cancel() 直接早退，用户彻底卡死。
 */
describe("自动重试尝试抛错后的回合终结", () => {
	it.each([
		{ enabled: true, retryAttempts: 1, retryStopReason: "attempts-exhausted" },
		{ enabled: false, retryAttempts: 0, retryStopReason: "disabled" },
	])(
		"用户发送请求失败后，反馈实际重试次数和策略停止原因 $retryStopReason",
		async ({ enabled, retryAttempts, retryStopReason }) => {
			const listeners: Array<(event: SessionEvent) => void> = [];
			const observed: SessionEvent[] = [];
			const fail = async (turnId: string) => {
				emitFailedTurn(listeners, turnId);
				return { status: "failed", sessionId: "session-1", turnId, error: failure(), messages: [] };
			};
			const session = { prompt: () => fail("initial"), retry: () => fail("retry") } as unknown as RuntimeSession;
			const host = withRuntimeHostSessionRetry(session, baseAssembly(listeners), {
				policy: new ConfigurableRuntimeTurnRetryPolicy({
					readSettings: () => ({ enabled, baseDelayMs: 0, maxRetries: 1 }),
				}),
				readFailure: () => failure(),
			});
			host.corePorts.eventStream.subscribe((event) => observed.push(event));
			const result = await host.corePorts.turnControl.prompt({ text: "继续" });
			const details = { retryAttempts, retryStopReason };
			expect(result).toMatchObject({ status: "failed", error: { ...failure(), details } });
			expect(observed.at(-2)).toMatchObject({ type: "error", retryAttempts, error: { ...failure(), details } });
			expect(observed.at(-1)).toMatchObject({ type: "session.lifecycle", phase: "agent_end" });
			if (enabled) expect(observed.at(-3)).toMatchObject({ type: "retry.end", failure: { details } });
			else expect(observed.some((event) => event.type === "retry.end")).toBe(false);
			await host.lifecycle.dispose();
		},
	);

	it("重试抛错也要把 running 落回 false", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const reasons: Array<{ running: boolean; reason: RunningChangedReason | undefined }> = [];

		const session = {
			prompt: async () => {
				emit(emitted, lifecycle("agent_start"));
				emit(emitted, errorEvent());
				emit(emitted, lifecycle("agent_end"));
				return { status: "failed", sessionId: "session-1", turnId: "turn-1", error: failure(), messages: [] };
			},
			// 第二次尝试：还没开 turn 就被拒（真实现场是 sessionBusy / turnPersistence）
			retry: async () => {
				throw new Error("Session is busy");
			},
			continue: async () => undefined,
			abort: async () => undefined,
		} as unknown as RuntimeSession;

		const host = new RuntimeHost({
			sessionBackend: {
				createAssembly: async () =>
					withRuntimeHostSessionRetry(session, baseAssembly(emitted), {
						policy: new ConfigurableRuntimeTurnRetryPolicy({
							readSettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 0 }),
						}),
						readFailure: (result) =>
							typeof result === "object" && result !== null && "error" in result ? failure() : undefined,
					}),
			},
		});
		host.onRunningChanged((_path, running, _sessionId, reason) => reasons.push({ running, reason }));
		await host.createSession({});

		const result = await host.prompt("session-1", { text: "还有什么别的地块吗" });
		expect(result).toMatchObject({ status: "failed", error: failure() });

		expect(reasons.at(-1)).toEqual({ running: false, reason: "error" });
		expect(host.getRunningSessionPaths()).toEqual([]);
		await host.close();
	});

	it("手动恢复复用自动重试，耗尽后回传最后一次失败并且只放行一次终态", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		let turn = 0;
		const session = {
			retry: async () => {
				const turnId = `attempt-${++turn}`;
				emitFailedTurn(emitted, turnId);
				return { status: "failed", turnId, error: failure() };
			},
		} as unknown as RuntimeSession;
		const host = await createRetryHost(session, emitted, 0);
		const observed: SessionEvent[] = [];
		try {
			const view = host.getSessionView("session-1");
			view.subscribe((event) => observed.push(event));
			const result = await view.retryWithOutcome();
			expect(result).toMatchObject({
				status: "failed",
				turnId: "attempt-4",
				error: { ...failure(), details: { retryAttempts: 3, retryStopReason: "attempts-exhausted" } },
			});
			expect(observed.filter(isAgentEnd)).toHaveLength(1);
			expect(observed.slice(-3)).toMatchObject([
				{ type: "retry.end", success: false, attempt: 3 },
				{ type: "error", turnId: result.turnId, error: result.error },
				{ type: "session.lifecycle", phase: "agent_end", turnId: result.turnId },
			]);
		} finally {
			await host.close();
		}
	});

	it("手动恢复中自动重试成功时返回新回合，取消时不伪造已落盘的回合", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		let turn = 0;
		const session = {
			retry: async () => {
				turn++;
				if (turn === 1) {
					emitFailedTurn(emitted, "failed");
					return { status: "failed", turnId: "failed", error: failure() };
				}
				if (turn === 2) return runRetryTurn(emitted);
				return { status: "cancelled", turnId: "not-started", started: false };
			},
		} as unknown as RuntimeSession;
		const host = await createRetryHost(session, emitted, 0);
		try {
			const view = host.getSessionView("session-1");
			const observed: SessionEvent[] = [];
			view.subscribe((event) => observed.push(event));
			await expect(view.retryWithOutcome()).resolves.toEqual({ status: "completed", turnId: "turn-r" });
			expect(host.getRunningSessionPaths()).toEqual([]);
			expect(observed.filter(isAgentEnd)).toMatchObject([{ turnId: "turn-r" }]);
			expect(observed.some((event) => event.type === "error")).toBe(false);
			await expect(view.retryWithOutcome()).resolves.toEqual({ status: "cancelled" });
		} finally {
			await host.close();
		}
	});

	it("不经 turnControl 启动的回合失败时也要放行 error/agent_end 并把 running 落回 false", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const observed: SessionEvent[] = [];
		const reasons: Array<{ running: boolean; reason: RunningChangedReason | undefined }> = [];

		const session = {
			prompt: async () => ({ status: "completed", sessionId: "session-1", turnId: "turn-0", messages: [] }),
			retry: async () => ({ status: "completed", sessionId: "session-1", turnId: "turn-0", messages: [] }),
			continue: async () => undefined,
			abort: async () => undefined,
		} as unknown as RuntimeSession;

		const host = new RuntimeHost({
			sessionBackend: {
				createAssembly: async () =>
					withRuntimeHostSessionRetry(session, baseAssembly(emitted), {
						policy: new ConfigurableRuntimeTurnRetryPolicy({
							readSettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 0 }),
						}),
						readFailure: (result) =>
							typeof result === "object" && result !== null && "error" in result ? failure() : undefined,
					}),
			},
		});
		host.onRunningChanged((_path, running, _sessionId, reason) => reasons.push({ running, reason }));
		await host.createSession({});
		host.subscribe("session-1", (event) => observed.push(event));

		// 模拟 sendQueuedNow / resumeQueue / requestContinuation 这类不经过 turnControl.prompt 的回合：
		// 启动 -> 服务 502 中断 -> turn.failed + agent_end。
		emit(emitted, lifecycle("agent_start"));
		expect(host.getRunningSessionPaths()).toEqual(["/tmp/session-1.jsonl"]);

		emit(emitted, errorEvent());
		emit(emitted, {
			...base(),
			type: "conversation.turn.failed",
			turnId: "turn-queued",
			error: failure(),
		} as SessionEvent);
		emit(emitted, lifecycle("agent_end"));

		expect(host.getRunningSessionPaths()).toEqual([]);
		expect(reasons.at(-1)).toEqual({ running: false, reason: "error" });
		expect(observed.some((event) => event.channel !== "assistant" && event.type === "error")).toBe(true);
		expect(observed.some((event) => event.type === "session.lifecycle" && event.phase === "agent_end")).toBe(true);
		await host.close();
	});

	it("不经 turnControl 启动的回合在排队 prompt 返回 queued 窗口内失败时仍会把 running 落回 false", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const reasons: Array<{ running: boolean; reason: RunningChangedReason | undefined }> = [];

		const session = {
			prompt: async () => {
				// 并发窗口：就在排队回执返回前，正在跑的非托管回合失败收尾。
				emit(emitted, errorEvent());
				emit(emitted, lifecycle("agent_end"));
				return { status: "queued", pendingCount: 1, id: "q-1" };
			},
			retry: async () => ({ status: "completed", sessionId: "session-1", turnId: "turn-0", messages: [] }),
			continue: async () => undefined,
			abort: async () => undefined,
		} as unknown as RuntimeSession;

		const host = new RuntimeHost({
			sessionBackend: {
				createAssembly: async () =>
					withRuntimeHostSessionRetry(session, baseAssembly(emitted), {
						policy: new ConfigurableRuntimeTurnRetryPolicy({
							readSettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 0 }),
						}),
						readFailure: (result) =>
							typeof result === "object" && result !== null && "error" in result ? failure() : undefined,
					}),
			},
		});
		host.onRunningChanged((_path, running, _sessionId, reason) => reasons.push({ running, reason }));
		await host.createSession({});

		emit(emitted, lifecycle("agent_start"));
		const receipt = await host.prompt("session-1", { text: "顺便改一下", streamingBehavior: "followUp" });

		expect(receipt).toMatchObject({ status: "queued" });
		expect(host.getRunningSessionPaths()).toEqual([]);
		expect(reasons.at(-1)).toEqual({ running: false, reason: "error" });
		await host.close();
	});

	it("托管回合在扣住 agent_end 后以非失败结果返回时不会吞掉 agent_end", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const reasons: Array<{ running: boolean; reason: RunningChangedReason | undefined }> = [];

		const session = {
			prompt: async () => {
				emit(emitted, lifecycle("agent_start"));
				emit(emitted, errorEvent());
				emit(emitted, lifecycle("agent_end"));
				return { status: "cancelled", sessionId: "session-1", turnId: "turn-1", messages: [] };
			},
			retry: async () => ({ status: "completed", sessionId: "session-1", turnId: "turn-1", messages: [] }),
			continue: async () => undefined,
			abort: async () => undefined,
		} as unknown as RuntimeSession;

		const host = new RuntimeHost({
			sessionBackend: {
				createAssembly: async () =>
					withRuntimeHostSessionRetry(session, baseAssembly(emitted), {
						policy: new ConfigurableRuntimeTurnRetryPolicy({
							readSettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 0 }),
						}),
						readFailure: (result) =>
							typeof result === "object" && result !== null && "error" in result ? failure() : undefined,
					}),
			},
		});
		host.onRunningChanged((_path, running, _sessionId, reason) => reasons.push({ running, reason }));
		await host.createSession({});

		await host.prompt("session-1", { text: "继续" });

		expect(host.getRunningSessionPaths()).toEqual([]);
		expect(reasons.at(-1)).toEqual({ running: false, reason: "agent_end" });
		await host.close();
	});
});

/**
 * 失败回合结束时，后台任务/子代理通知会经 requestContinuation 让内核立刻开出续跑
 * 回合。此时自动重试已经没有意义：session.retry() 只会被 sessionBusy 拒绝。旧实现
 * 随后放行失败回合扣住的 error 与（合成的）agent_end，把正在运行的续跑回合标成
 * 已结束，侧边栏因此丢失运行态。
 */
describe("自动重试被其他回合接管", () => {
	it("失败后内核立即开出续跑回合时放弃重试且保持 running", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const reasons: Array<{ running: boolean; reason: RunningChangedReason | undefined }> = [];
		const session = {
			prompt: async () => {
				emitFailedTurn(emitted, "turn-a");
				// 内核在失败回合收尾时同步开出续跑回合，早于重试协调器拿到结果。
				emitTurnStart(emitted, "turn-c");
				return { status: "failed", sessionId: "session-1", turnId: "turn-a", error: failure(), messages: [] };
			},
			retry: async () => runRetryTurn(emitted),
			continue: async () => undefined,
			abort: async () => undefined,
		} as unknown as RuntimeSession;
		const host = await createRetryHost(session, emitted, 0);
		const observed: SessionEvent[] = [];
		host.subscribe("session-1", (event) => observed.push(event));
		host.onRunningChanged((_path, running, _sessionId, reason) => reasons.push({ running, reason }));

		await host.prompt("session-1", { text: "继续" });

		expect(host.getRunningSessionPaths()).toEqual(["/tmp/session-1.jsonl"]);
		expect(observed.some(isRetryTurn)).toBe(false);
		expect(observed.some((event) => event.type === "retry.start")).toBe(false);
		const continuationStart = observed.findIndex(
			(event) => event.type === "conversation.turn.started" && event.turnId === "turn-c",
		);
		expect(observed.findIndex((event) => isRuntimeError(event, "turn-a"))).toBeGreaterThanOrEqual(0);
		expect(observed.slice(continuationStart).some(isAgentEnd)).toBe(false);

		emitTurnCompleted(emitted, "turn-c");
		expect(host.getRunningSessionPaths()).toEqual([]);
		expect(reasons.at(-1)).toEqual({ running: false, reason: "agent_end" });
		await host.close();
	});

	it("退避期间开出的回合会立即终止重试，并先宣告重试结束再放行失败", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const session = {
			prompt: async () => {
				emitFailedTurn(emitted, "turn-a");
				return { status: "failed", sessionId: "session-1", turnId: "turn-a", error: failure(), messages: [] };
			},
			retry: async () => runRetryTurn(emitted),
			continue: async () => undefined,
			abort: async () => undefined,
		} as unknown as RuntimeSession;
		const host = await createRetryHost(session, emitted, 60_000);
		const observed: SessionEvent[] = [];
		let notifyScheduled: (() => void) | undefined;
		const scheduled = new Promise<void>((resolve) => {
			notifyScheduled = resolve;
		});
		host.subscribe("session-1", (event) => {
			observed.push(event);
			if (event.type === "retry.start") notifyScheduled?.();
		});

		const prompt = host.prompt("session-1", { text: "继续" });
		await scheduled;
		emitTurnStart(emitted, "turn-c");
		// 退避 60s：只有接管后立即终止重试，prompt 才会在测试超时前返回。
		await prompt;

		expect(observed.some(isRetryTurn)).toBe(false);
		expect(host.getRunningSessionPaths()).toEqual(["/tmp/session-1.jsonl"]);
		const retryEnd = observed.findIndex((event) => event.type === "retry.end");
		const failed = observed.findIndex((event) => isRuntimeError(event, "turn-a"));
		const continuationStart = observed.findIndex(
			(event) => event.type === "conversation.turn.started" && event.turnId === "turn-c",
		);
		expect(observed[retryEnd]).toMatchObject({ success: false, failure: { code: "RETRY_SUPERSEDED" } });
		expect(observed[failed]).toMatchObject({ retryAttempts: 0 });
		expect(retryEnd).toBeLessThan(failed);
		expect(failed).toBeLessThan(continuationStart);
		expect(observed.filter((event) => event.type === "retry.end")).toHaveLength(1);
		expect(observed.slice(continuationStart).some(isAgentEnd)).toBe(false);

		emitTurnCompleted(emitted, "turn-c");
		expect(host.getRunningSessionPaths()).toEqual([]);
		await host.close();
	}, 5_000);

	it("退避期间安全停止只作用于对应回合，保留实际错误且不再发起请求", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const session = {
			prompt: async () => {
				emitFailedTurn(emitted, "turn-a");
				return { status: "failed", sessionId: "session-1", turnId: "turn-a", error: failure(), messages: [] };
			},
			retry: async () => runRetryTurn(emitted),
		} as unknown as RuntimeSession;
		const host = await createRetryHost(session, emitted, 60_000);
		const observed: SessionEvent[] = [];
		let notifyScheduled: (() => void) | undefined;
		const scheduled = new Promise<void>((resolve) => {
			notifyScheduled = resolve;
		});
		host.subscribe("session-1", (event) => {
			observed.push(event);
			if (event.type === "retry.start") notifyScheduled?.();
		});
		try {
			const prompt = host.prompt("session-1", { text: "继续" });
			await scheduled;
			expect(host.requestStopAtCheckpoint("session-1", "other-turn")).toBe("idle");
			expect(host.requestStopAtCheckpoint("session-1", "turn-a")).toBe("requested");
			await expect(prompt).resolves.toMatchObject({ status: "failed", error: failure() });
			expect(observed.some(isRetryTurn)).toBe(false);
			expect(observed.find((event) => event.type === "retry.end")).toMatchObject({
				failure: { code: "RETRY_CANCELLED" },
			});
			expect(observed.filter(isAgentEnd)).toHaveLength(1);
			expect(host.getRunningSessionPaths()).toEqual([]);
		} finally {
			await host.close();
		}
	});

	it("接管回合在退避期内跑完后不再重试失败回合", async () => {
		const emitted: Array<(event: SessionEvent) => void> = [];
		const session = {
			prompt: async () => {
				emitFailedTurn(emitted, "turn-a");
				emitTurnStart(emitted, "turn-c");
				emitTurnCompleted(emitted, "turn-c");
				return { status: "failed", sessionId: "session-1", turnId: "turn-a", error: failure(), messages: [] };
			},
			retry: async () => runRetryTurn(emitted),
			continue: async () => undefined,
			abort: async () => undefined,
		} as unknown as RuntimeSession;
		const host = await createRetryHost(session, emitted, 0);
		const observed: SessionEvent[] = [];
		host.subscribe("session-1", (event) => observed.push(event));

		await host.prompt("session-1", { text: "继续" });

		expect(observed.some(isRetryTurn)).toBe(false);
		expect(host.getRunningSessionPaths()).toEqual([]);
		// 失败回合的 error 不能被接管回合的正常收尾静默吞掉。
		expect(observed.some((event) => isRuntimeError(event, "turn-a"))).toBe(true);
		await host.close();
	});
});

async function createRetryHost(
	session: RuntimeSession,
	emitted: Array<(event: SessionEvent) => void>,
	baseDelayMs: number,
): Promise<RuntimeHost> {
	const host = new RuntimeHost({
		sessionBackend: {
			createAssembly: async () =>
				withRuntimeHostSessionRetry(session, baseAssembly(emitted), {
					policy: new ConfigurableRuntimeTurnRetryPolicy({
						readSettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs, maxDelayMs: baseDelayMs }),
					}),
					readFailure: (result) =>
						typeof result === "object" && result !== null && "error" in result ? failure() : undefined,
				}),
		},
	});
	await host.createSession({});
	return host;
}

/** 与 kernel-session-events 对齐的失败回合事件顺序。 */
function emitFailedTurn(listeners: Array<(event: SessionEvent) => void>, turnId: string): void {
	emitTurnStart(listeners, turnId);
	emit(listeners, { ...errorEvent(), turnId } as SessionEvent);
	emit(listeners, { ...base(), type: "conversation.turn.failed", turnId, error: failure() } as SessionEvent);
	emit(listeners, turnLifecycle("agent_end", turnId));
}

function emitTurnStart(listeners: Array<(event: SessionEvent) => void>, turnId: string): void {
	emit(listeners, { ...base(), type: "conversation.turn.started", turnId } as SessionEvent);
	emit(listeners, turnLifecycle("agent_start", turnId));
}

/** 引擎先发 agent_end，Kernel 随后落盘 turn.completed。 */
function emitTurnCompleted(listeners: Array<(event: SessionEvent) => void>, turnId: string): void {
	emit(listeners, turnLifecycle("agent_end", turnId));
	emit(listeners, { ...base(), type: "conversation.turn.completed", turnId, stopReason: "stop" } as SessionEvent);
}

/** 真正执行的重试会开出自己的 Turn；用它作为「重试是否被执行」的可观察证据。 */
async function runRetryTurn(listeners: Array<(event: SessionEvent) => void>) {
	emitTurnStart(listeners, "turn-r");
	emitTurnCompleted(listeners, "turn-r");
	return { status: "completed", sessionId: "session-1", turnId: "turn-r", messages: [] };
}

function isRetryTurn(event: SessionEvent): boolean {
	return event.type === "conversation.turn.started" && event.turnId === "turn-r";
}

function turnLifecycle(phase: "agent_start" | "agent_end", turnId: string): SessionEvent {
	return { ...base(), type: "session.lifecycle", phase, turnId } as SessionEvent;
}

function isRuntimeError(event: SessionEvent, turnId: string): boolean {
	return event.channel !== "assistant" && event.type === "error" && event.turnId === turnId;
}

function isAgentEnd(event: SessionEvent): boolean {
	return event.type === "session.lifecycle" && event.phase === "agent_end";
}

function emit(listeners: Array<(event: SessionEvent) => void>, event: SessionEvent): void {
	for (const listener of listeners) listener(event);
}

function base(): { schemaVersion: 1; sessionId: string; eventId: string; timestamp: number; source: "runtime-core" } {
	return {
		schemaVersion: 1,
		sessionId: "session-1",
		eventId: `e-${Math.random()}`,
		timestamp: 1,
		source: "runtime-core",
	};
}

function failure() {
	return {
		code: "AI_TRANSPORT_FAILED",
		message: "503 auth_unavailable: no auth available",
		retryable: true,
		origin: "provider" as const,
	};
}

function errorEvent(): SessionEvent {
	return { ...base(), type: "error", error: failure() } as SessionEvent;
}

function lifecycle(phase: "agent_start" | "agent_end" | "aborted"): SessionEvent {
	return { ...base(), type: "session.lifecycle", phase } as SessionEvent;
}

function baseAssembly(emitted: Array<(event: SessionEvent) => void>): RuntimeHostSessionAssembly {
	return {
		lifecycle: { sessionId: "session-1", sessionPath: "/tmp/session-1.jsonl", dispose: async () => {} },
		historyReader: { readHistory: () => [] },
		historyController: {
			navigateForEdit: async () => ({ text: "", cancelled: false }),
			switchBranch: async () => ({ leafId: "" }),
			appendBranchSummary: async () => ({ entryId: "" }),
			deleteMessage: async () => ({ leafId: null }),
			replaceLastUserMessage: async () => ({ leafId: null }),
			forkSession: async () => ({ path: "", text: "" }),
			setName: async () => {},
		},
		executionController: { isBusy: () => false, reconfigure: async () => {} },
		workspaceView: { readWorkingDirectory: () => undefined },
		configurationController: { setSteeringMode: () => {}, setFollowUpMode: () => {} },
		modelController: { selectModel: async () => {}, setThinkingLevel: () => {}, refreshAuth: async () => {} },
		modelView: {
			readCurrentModel: () => undefined,
			refreshAvailableModels: () => {},
			readAvailableModels: () => [],
			resolveApiKey: async () => undefined,
		},
		corePorts: {
			turnControl: {
				prompt: async () => undefined,
				requestStopAtCheckpoint: () => "idle",
				continue: async () => {},
				retry: async () => {},
				abort: async () => {},
			},
			eventStream: {
				subscribe: (handler: (event: SessionEvent) => void) => {
					emitted.push(handler);
					return () => {};
				},
			},
			stateReader: {
				readState: () => ({
					thinkingLevel: "off",
					activeToolNames: [],
					isStreaming: false,
					messageCount: 0,
				}),
				readMessages: () => [],
			},
		},
	} as unknown as RuntimeHostSessionAssembly;
}
