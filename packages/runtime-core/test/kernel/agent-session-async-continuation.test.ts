import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	type Message,
	type Model,
	type ToolCall,
	Type,
	type UserMessage,
} from "@tengen/ai";
import { describe, expect, it, vi } from "vitest";
import {
	AgentCoreTurnEngine,
	type Clock,
	type ContextStrategy,
	type ConversationMetadata,
	type ConversationRepository,
	type CreateConversationInput,
	createAgentSession,
	type EventSink,
	type IdGenerator,
	type KernelEvent,
	type RuntimeSnapshot,
	type SessionContextRecord,
	type SessionInputQueueSnapshot,
	type SessionInputRequest,
	StaticRuntimeSnapshotProvider,
	type StoredConversation,
	type StoredSessionEvent,
	TurnPipeline,
	type TurnResult,
} from "../../src/kernel/index.js";

describe("AgentSession asynchronous continuation", () => {
	it("wakes an idle session without adding a user input", async () => {
		const fixture = createFixture();
		const session = await createAgentSession({ id: "session-idle", pipeline: fixture.pipeline });

		const context = [contextRecord("background result")];
		await session.requestContinuation(context);

		expect(fixture.continueTurn).toHaveBeenCalledOnce();
		expect(fixture.continueTurn).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(AbortSignal),
			expect.anything(),
			context,
		);
		expect(fixture.runTurn).not.toHaveBeenCalled();
	});

	it("waits for an active turn and coalesces notifications into one continuation", async () => {
		const fixture = createFixture({ blockRun: true });
		const session = await createAgentSession({ id: "session-running", pipeline: fixture.pipeline });
		const activeTurn = session.send({ message: userMessage("working") });
		await vi.waitFor(() => expect(fixture.runTurn).toHaveBeenCalledOnce());

		const first = session.requestContinuation([contextRecord("first")]);
		const second = session.requestContinuation([contextRecord("second")]);
		expect(fixture.continueTurn).not.toHaveBeenCalled();

		fixture.completeRun();
		await activeTurn;
		await Promise.all([first, second]);

		expect(fixture.continueTurn).toHaveBeenCalledOnce();
		expect(fixture.continueTurn.mock.calls[0]?.[3]).toEqual([contextRecord("first"), contextRecord("second")]);
	});

	it("discards a pending continuation when the active turn is cancelled", async () => {
		const fixture = createFixture({ blockRun: true });
		const session = await createAgentSession({ id: "session-cancelled", pipeline: fixture.pipeline });
		const activeTurn = session.send({ message: userMessage("working") });
		await vi.waitFor(() => expect(fixture.runTurn).toHaveBeenCalledOnce());

		const continuation = session.requestContinuation([contextRecord("completed task")]);
		const rejected = expect(continuation).rejects.toMatchObject({ code: "turn_interrupted" });
		const stopping = session.cancel("user stopped");
		const lateContinuation = session.requestContinuation([contextRecord("late completion")]);
		const lateRejected = expect(lateContinuation).rejects.toMatchObject({ code: "turn_interrupted" });
		fixture.completeRun(abortedTurn("turn-run"));

		await activeTurn;
		await stopping;
		await Promise.all([rejected, lateRejected]);
		expect(fixture.continueTurn).not.toHaveBeenCalled();

		await session.send({ message: userMessage("follow up") });
		expect(fixture.runTurn).toHaveBeenCalledTimes(2);
	});

	it("rejects notifications after the session is closed", async () => {
		const fixture = createFixture();
		const session = await createAgentSession({ id: "session-closed", pipeline: fixture.pipeline });
		await session.close();

		await expect(session.requestContinuation()).rejects.toMatchObject({ code: "session_closed" });
	});

	it("attaches next-turn context after the next explicit user input", async () => {
		const fixture = createFixture();
		const session = await createAgentSession({ id: "session-next-turn", pipeline: fixture.pipeline });
		const context = [contextRecord("next turn")];
		session.queueNextTurnContext(context);

		await session.send({ message: userMessage("prompt") });

		expect(fixture.runTurn.mock.calls[0]?.[1]).toEqual({
			message: userMessage("prompt"),
			trailingContext: context,
		});
	});

	it("records idle context without starting a turn", async () => {
		const fixture = createFixture();
		const session = await createAgentSession({ id: "session-record", pipeline: fixture.pipeline });
		const context = [contextRecord("record only")];

		await session.recordContext(context);

		expect(fixture.recordContext).toHaveBeenCalledWith(expect.anything(), context);
		expect(fixture.runTurn).not.toHaveBeenCalled();
		expect(fixture.continueTurn).not.toHaveBeenCalled();
	});

	it("admits a requested prompt after a bounded cancellation fully releases the active turn", async () => {
		const first = deferredTurn();
		const second = deferredTurn();
		const runRequest = vi
			.fn<TurnPipeline["runRequest"]>()
			.mockImplementationOnce(() => first.promise)
			.mockImplementationOnce(() => second.promise);
		const fixture = createFixture();
		const session = await createAgentSession({
			id: "session-waiting-admission",
			pipeline: { ...fixture.pipeline, runRequest } as unknown as TurnPipeline,
		});
		const active = session.sendRequest(inputRequest("first"));
		await vi.waitFor(() => expect(runRequest).toHaveBeenCalledOnce());

		await session.cancel("bounded stop", { waitMs: 0 });
		expect(session.state).toBe("cancelling");
		const admitted = session.sendRequestWhenAvailable(inputRequest("second"));
		expect(runRequest).toHaveBeenCalledOnce();

		first.resolve(abortedTurn("turn-first"));
		await active;
		await vi.waitFor(() => expect(runRequest).toHaveBeenCalledTimes(2));
		second.resolve(completedTurn("turn-second"));
		await expect(admitted).resolves.toMatchObject({ status: "completed", turnId: "turn-second" });
	});

	it("cancels a prompt that is still waiting without aborting the active turn", async () => {
		const first = deferredTurn();
		const runRequest = vi.fn<TurnPipeline["runRequest"]>(() => first.promise);
		const fixture = createFixture();
		const session = await createAgentSession({
			id: "session-cancel-waiter",
			pipeline: { ...fixture.pipeline, runRequest } as unknown as TurnPipeline,
		});
		const active = session.sendRequest(inputRequest("first"));
		await vi.waitFor(() => expect(runRequest).toHaveBeenCalledOnce());
		const controller = new AbortController();
		const waiting = session.sendRequestWhenAvailable(inputRequest("second"), undefined, controller.signal);

		controller.abort("cancel only the waiting prompt");
		await expect(waiting).rejects.toBe("cancel only the waiting prompt");

		expect(runRequest).toHaveBeenCalledOnce();
		expect(runRequest.mock.calls[0]?.[2].aborted).toBe(false);
		first.resolve(completedTurn("turn-first"));
		await active;
	});

	it("injects background task notifications into the active turn after the tool batch without starting a second turn", async () => {
		const executedTools: string[] = [];
		const modelContexts: Message[][] = [];
		const queueSnapshots: SessionInputQueueSnapshot[] = [];
		let notificationDelivered: Promise<void> | undefined;

		const responses: AssistantMessage[] = [
			assistantMessage(
				[toolCall("call-1", "work", { step: "first" }), toolCall("call-2", "work", { step: "second" })],
				"toolUse",
			),
			assistantMessage([{ type: "text", text: "handled notification in the same turn" }]),
		];
		let responseIndex = 0;

		const harness = createRealSessionHarness({
			responses: (_model, context) => {
				modelContexts.push([...context.messages]);
				const response = responses[responseIndex];
				if (!response) throw new Error(`Unexpected extra model call #${responseIndex}`);
				responseIndex += 1;
				return recordedStream(response);
			},
			onQueueChange: (snapshot) => queueSnapshots.push(snapshot),
			executeTool: async (input) => {
				const step = String(input.step);
				executedTools.push(step);
				if (step === "first") {
					notificationDelivered = harness.session.requestContinuation([
						{
							type: "task-notification",
							content: [{ type: "text", text: "<task-notification>b1 failed</task-notification>" }],
							modelVisible: true,
							display: true,
						},
					]);
				}
				return { content: [{ type: "text", text: `done:${step}` }] };
			},
		});
		await harness.init();

		const turnResult = await harness.session.send({ message: userMessage("执行方案") });
		await notificationDelivered;

		expect(turnResult.status).toBe("completed");
		// Both sibling tool calls in the batch must run; background notification must not skip tool #2.
		expect(executedTools).toEqual(["first", "second"]);
		// Only one Turn runs — no second continuation Turn after the first finishes.
		const startedTurns = harness.events.filter((event) => event.type === "turn.started");
		expect(startedTurns).toHaveLength(1);
		// Second model call within the same Turn receives the notification after both tool results.
		expect(modelContexts).toHaveLength(2);
		expect(modelContexts[1]?.slice(-3)).toMatchObject([
			{ role: "toolResult", toolCallId: "call-1", isError: false },
			{ role: "toolResult", toolCallId: "call-2", isError: false },
			{ role: "user", content: [{ type: "text", text: "<task-notification>b1 failed</task-notification>" }] },
		]);
		// Persisted in chronological order under the single turnId, with no user queue pollution.
		const stored = await harness.repository.load("session-real");
		const storedEventTypes = stored.events.map((event) => {
			if (event.type === "message.appended") return `${event.type}:${event.message.role}`;
			if (event.type === "context.appended") return `${event.type}:${event.record.type}`;
			return event.type;
		});
		expect(storedEventTypes).toEqual([
			"turn.started",
			"message.appended:user",
			"message.appended:assistant",
			"message.appended:toolResult",
			"context.appended:tengen.tool_timing",
			"message.appended:toolResult",
			"context.appended:tengen.tool_timing",
			"context.appended:task-notification",
			"message.appended:assistant",
			"turn.completed",
		]);
		expect(queueSnapshots).toEqual([]);
	});

	it("injects notifications arriving during final text generation into the same turn", async () => {
		const modelContexts: Message[][] = [];
		let notificationDelivered: Promise<void> | undefined;
		let callCount = 0;

		const harness = createRealSessionHarness({
			responses: (_model, context) => {
				modelContexts.push([...context.messages]);
				callCount += 1;
				if (callCount === 1) {
					notificationDelivered = harness.session.requestContinuation([
						{
							type: "task-notification",
							content: [{ type: "text", text: "<task-notification>late b2 done</task-notification>" }],
							modelVisible: true,
							display: true,
						},
					]);
					return recordedStream(assistantMessage([{ type: "text", text: "initial summary" }]));
				}
				return recordedStream(assistantMessage([{ type: "text", text: "updated with b2" }]));
			},
		});
		await harness.init();

		const turnResult = await harness.session.send({ message: userMessage("finish up") });
		await notificationDelivered;

		expect(turnResult.status).toBe("completed");
		expect(modelContexts).toHaveLength(2);
		expect(harness.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
		expect(modelContexts[1]?.at(-1)).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "<task-notification>late b2 done</task-notification>" }],
		});
	});

	it("rejects in-turn notification waiters when the active turn is cancelled after consuming them", async () => {
		let releaseSecondModelCall!: () => void;
		const secondCallStarted = new Promise<void>((resolve) => {
			releaseSecondModelCall = resolve;
		});
		let secondCallMessages: Message[] = [];
		let notificationDelivered: Promise<void> | undefined;
		let callCount = 0;

		const harness = createRealSessionHarness({
			responses: (_model, context, streamOptions) => {
				callCount += 1;
				if (callCount === 1) {
					return recordedStream(assistantMessage([toolCall("call-1", "work", { step: "trigger" })], "toolUse"));
				}
				secondCallMessages = [...context.messages];
				const stream = new AssistantMessageEventStream();
				releaseSecondModelCall();
				streamOptions?.signal?.addEventListener(
					"abort",
					() => stream.push({ type: "error", reason: "aborted", error: assistantMessage([], "aborted") }),
					{ once: true },
				);
				return stream;
			},
			executeTool: async () => {
				notificationDelivered = harness.session.requestContinuation([contextRecord("consumed then cancelled")]);
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		await harness.init();

		const activeTurn = harness.session.send({ message: userMessage("run") });
		await secondCallStarted;
		expect(secondCallMessages.at(-1)).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "consumed then cancelled" }],
		});
		const rejected = expect(notificationDelivered).rejects.toMatchObject({ code: "turn_interrupted" });
		await harness.session.cancel("user stopped");
		await activeTurn;
		await rejected;
		expect(harness.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
	});

	it("persists non-model-visible async context in-turn without triggering an extra model call or turn", async () => {
		let callCount = 0;
		let notificationDelivered: Promise<void> | undefined;
		const harness = createRealSessionHarness({
			responses: () => {
				callCount += 1;
				if (callCount === 1) {
					notificationDelivered = harness.session.requestContinuation([
						{
							type: "internal-audit",
							content: [{ type: "text", text: "silent metadata" }],
							modelVisible: false,
						},
					]);
				}
				return recordedStream(assistantMessage([{ type: "text", text: "done" }]));
			},
		});
		await harness.init();

		const result = await harness.session.send({ message: userMessage("hello") });
		await notificationDelivered;

		expect(result.status).toBe("completed");
		expect(callCount).toBe(1);
		expect(harness.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
		const stored = await harness.repository.load("session-real");
		expect(stored.events.filter((event) => event.type === "context.appended")).toHaveLength(1);
	});

	it("coalesces multiple background notifications during sendRequest into the same turn", async () => {
		const modelContexts: Message[][] = [];
		const deliveries: Promise<void>[] = [];
		let callCount = 0;
		const harness = createRealSessionHarness({
			responses: (_model, context) => {
				modelContexts.push([...context.messages]);
				callCount += 1;
				if (callCount === 1) {
					return recordedStream(assistantMessage([toolCall("call-1", "work", { step: "build" })], "toolUse"));
				}
				return recordedStream(assistantMessage([{ type: "text", text: "integrated both" }]));
			},
			executeTool: async () => {
				deliveries.push(
					harness.session.requestContinuation([contextRecord("<task-notification>b1 ok</task-notification>")]),
					harness.session.requestContinuation([contextRecord("<task-notification>b2 ok</task-notification>")]),
				);
				return { content: [{ type: "text", text: "build done" }] };
			},
		});
		await harness.init();

		const result = await harness.session.sendRequest(
			inputRequest("执行方案"),
			{},
			{
				prepare: async (req) => ({
					action: "continue",
					input: { message: userMessage(req.displayText ?? "") },
				}),
			},
		);
		await Promise.all(deliveries);

		expect(result).toMatchObject({ status: "completed" });
		expect(harness.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
		expect(modelContexts).toHaveLength(2);
		expect(modelContexts[1]?.slice(-2)).toMatchObject([
			{ role: "user", content: [{ type: "text", text: "<task-notification>b1 ok</task-notification>" }] },
			{ role: "user", content: [{ type: "text", text: "<task-notification>b2 ok</task-notification>" }] },
		]);
		const lifecyclePhases = harness.events
			.filter(
				(event): event is Extract<KernelEvent, { type: "session.observation" }> =>
					event.type === "session.observation" && event.observation.type === "lifecycle",
			)
			.map((event) => (event.observation as { phase: string }).phase);
		expect(lifecyclePhases.filter((phase) => phase === "turn_start")).toHaveLength(2);
		expect(lifecyclePhases.filter((phase) => phase === "turn_end")).toHaveLength(2);
	});

	it("rejects undelivered continuation waiter when session is cancelled while waiting for prior event delivery", async () => {
		let releaseToolResultPersist!: () => void;
		const toolResultPersistStarted = new Promise<void>((resolve) => {
			releaseToolResultPersist = resolve;
		});
		let unblockToolResultPersist!: () => void;
		const toolResultPersistGate = new Promise<void>((resolve) => {
			unblockToolResultPersist = resolve;
		});
		let continuationPromise!: Promise<void>;
		let callCount = 0;

		const harness = createRealSessionHarness({
			responses: () => {
				callCount += 1;
				return recordedStream(assistantMessage([toolCall("call-1", "work", { step: "build" })], "toolUse"));
			},
			executeTool: async () => {
				continuationPromise = harness.session.requestContinuation([
					contextRecord("<task-notification>late cancel</task-notification>"),
				]);
				return { content: [{ type: "text", text: "build done" }] };
			},
			beforeAppend: async (nextEvents) => {
				const isToolResult = nextEvents.some(
					(event) => event.type === "message.appended" && event.message.role === "toolResult",
				);
				if (isToolResult) {
					releaseToolResultPersist();
					await toolResultPersistGate;
				}
			},
		});
		await harness.init();

		const turnPromise = harness.session.send({ message: userMessage("start") });
		await toolResultPersistStarted;
		const cancelPromise = harness.session.cancel();
		unblockToolResultPersist();

		const [turnResult] = await Promise.all([turnPromise, cancelPromise]);
		expect(turnResult.status).toBe("cancelled");
		await expect(continuationPromise).rejects.toThrow(/cancel/i);
		expect(callCount).toBe(1);
		const stored = await harness.repository.load("session-real");
		// 取消发生在工具结果提交期间：同批的计时保留，排队的通知不得落盘。
		expect(stored.events.filter((event) => event.type === "context.appended")).toMatchObject([
			{
				record: {
					type: "tengen.tool_timing",
					modelVisible: false,
					display: false,
					metadata: { toolCallId: "call-1" },
				},
			},
		]);
	});
});

describe("AgentSession 模型请求间安全检查点", () => {
	it("生成时点发指定消息不打断当前请求，整批工具完成后在同一回合优先发送且不重复", async () => {
		const run = await startCheckpointTurn();
		await run.enqueue("later");
		const id = await run.enqueue("priority");
		expect(await run.session.sendQueuedNow(id)).toEqual({ status: "promoted" });
		expect(await run.session.sendQueuedNow(id)).toEqual({ status: "promoted" });
		expect(run.session.listQueue().entries).toHaveLength(2);
		expect(run.snapshots.at(-1)?.entries.find((entry) => entry.id === id)?.pendingAtCheckpoint).toBe(true);
		expect(run.signal.aborted).toBe(false);
		expect(run.contexts).toHaveLength(1);

		run.finishWithTools();
		await expect(run.active).resolves.toMatchObject({ status: "completed", turnId: run.turnId });
		expect(run.tools).toEqual(["first", "second"]);
		expect(run.contexts).toHaveLength(3);
		expect(run.contexts[1]?.slice(-3)).toMatchObject([
			{ role: "toolResult", toolCallId: "a", isError: false },
			{ role: "toolResult", toolCallId: "b", isError: false },
			{ role: "user", content: "priority" },
		]);
		expect(run.contexts[2]?.at(-1)).toMatchObject({ role: "user", content: "later" });
		const stored = await run.repository.load(run.session.id);
		expect(stored.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
		expect(
			stored.events.filter((event) => event.type === "message.appended" && event.message.role === "user"),
		).toMatchObject([
			{ message: { content: "start" } },
			{ messageId: "message-priority" },
			{ messageId: "message-later" },
		]);
		expect(run.session.listQueue().entries).toEqual([]);
	});

	it("纯文本回复结束时只插入未撤回的点发消息", async () => {
		const run = await startCheckpointTurn();
		const recalled = await run.enqueue("recall");
		const sent = await run.enqueue("send");
		await run.session.sendQueuedNow(recalled);
		expect(run.session.recallQueued(recalled)?.input.request?.displayText).toBe("recall");
		expect(await run.session.sendQueuedNow(recalled)).toEqual({ status: "missing" });
		await run.session.sendQueuedNow(sent);
		run.finishText();
		await expect(run.active).resolves.toMatchObject({ status: "completed", turnId: run.turnId });
		expect(run.signal.aborted).toBe(false);
		expect(run.contexts).toHaveLength(2);
		expect(run.contexts[1]).toMatchObject([
			{ role: "user", content: "start" },
			{ role: "assistant", content: [{ text: "complete" }] },
			{ role: "user", content: "send" },
		]);
	});

	it("多条点发按点击顺序分次消费，普通消息仍在最后", async () => {
		const run = await startCheckpointTurn();
		await run.enqueue("later");
		const second = await run.enqueue("second");
		const first = await run.enqueue("first");
		await run.session.sendQueuedNow(first);
		await run.session.sendQueuedNow(second);
		run.finishText();
		await expect(run.active).resolves.toMatchObject({ status: "completed", turnId: run.turnId });
		expect(run.contexts.map((context) => context.at(-1)?.content)).toEqual(["start", "first", "second", "later"]);
	});

	it("在点发消息准备期间撤回，已完成的纯文本回复不会被无输入的请求重复生成", async () => {
		let recalled: string | undefined;
		const run = await startCheckpointTurn({
			beforeQueuedInput: () => {
				recalled = run.session.recallQueued(id)?.input.request?.displayText;
			},
		});
		const id = await run.enqueue("recall");
		await run.session.sendQueuedNow(id);
		run.finishText();
		await expect(run.active).resolves.toMatchObject({ status: "completed" });
		expect(recalled).toBe("recall");
		expect(run.session.listQueue().entries).toEqual([]);
		expect(run.contexts).toHaveLength(1);
	});

	it("点发消息准备失败时不丢失原始请求，也不会向模型发送不完整输入", async () => {
		const run = await startCheckpointTurn({
			beforeQueuedInput: () => {
				throw new Error("attachment is unavailable");
			},
		});
		const id = await run.enqueue("keep");
		await run.session.sendQueuedNow(id);
		run.finishText();
		await expect(run.active).resolves.toMatchObject({ status: "failed" });
		expect(run.contexts).toHaveLength(1);
		expect(run.session.listQueue()).toMatchObject({ paused: true, entries: [{ id }] });
		expect(run.session.recallQueued(id)?.input.request).toMatchObject({
			messageId: "message-keep",
			payload: { text: "keep" },
		});
	});

	it("首次停止优先于已点发的消息，串行工具全部执行并落盘后才停止，暂停余下队列", async () => {
		const run = await startCheckpointTurn();
		const id = await run.enqueue("keep");
		await run.session.sendQueuedNow(id);
		expect(run.session.activeTurnId).toBe(run.turnId);
		const pending = expect(run.session.requestContinuation()).rejects.toMatchObject({ code: "turn_interrupted" });
		expect(run.session.requestStopAtCheckpoint(run.turnId)).toBe("requested");
		expect(run.session.requestStopAtCheckpoint(run.turnId)).toBe("already_requested");
		await pending;
		await expect(run.session.requestContinuation()).rejects.toMatchObject({ code: "turn_interrupted" });
		expect(run.snapshots.at(-1)?.stopRequestedTurnId).toBe(run.turnId);
		expect(run.signal.aborted).toBe(false);

		run.finishWithTools();
		await expect(run.active).resolves.toMatchObject({ status: "cancelled", turnId: run.turnId });
		expect(run.signal.aborted).toBe(false);
		expect(run.tools).toEqual(["first", "second"]);
		expect(run.contexts).toHaveLength(1);
		const stored = await run.repository.load(run.session.id);
		expect(stored.messages).toMatchObject([
			{ role: "user", content: "start" },
			{ role: "assistant", stopReason: "toolUse" },
			{ role: "toolResult", toolCallId: "a", isError: false },
			{ role: "toolResult", toolCallId: "b", isError: false },
		]);
		expect(stored.events.at(-1)).toMatchObject({ type: "turn.cancelled", turnId: run.turnId });
		// turn.cancelled 自带 aborted → agent_end，不能提前发出一次自然结束。
		expect(
			run.events.filter(
				(event) =>
					event.type === "session.observation" &&
					event.observation.type === "lifecycle" &&
					event.observation.phase === "agent_end",
			),
		).toEqual([]);
		expect(run.session.activeTurnId).toBeUndefined();
		expect(run.session.requestStopAtCheckpoint(run.turnId)).toBe("idle");
		const queue = run.session.listQueue();
		expect(queue).toMatchObject({ paused: true, entries: [{ id }] });
		expect(queue.stopRequestedTurnId).toBeUndefined();
		expect(queue.entries[0]?.pendingAtCheckpoint).not.toBe(true);
	});

	it("纯文本安全停止保留完整回复，不消费压缩屏障及后续消息，下一次显式输入可用", async () => {
		const run = await startCheckpointTurn();
		const operation = run.session.queueOperation({ type: "context.compact" });
		const after = await run.enqueue("after");
		expect(await run.session.sendQueuedNow(after)).toEqual({ status: "missing" });
		expect(run.session.requestStopAtCheckpoint(run.turnId)).toBe("requested");
		run.finishText();
		await expect(run.active).resolves.toMatchObject({ status: "cancelled" });
		expect(run.signal.aborted).toBe(false);
		expect(run.session.listQueue()).toMatchObject({ paused: true, entries: [{ id: operation.id }, { id: after }] });
		expect(run.contexts).toHaveLength(1);

		await expect(run.session.sendRequest(inputRequest("next"))).resolves.toMatchObject({ status: "completed" });
		expect(run.contexts).toHaveLength(2);
		expect(run.contexts[1]).toMatchObject([
			{ role: "user", content: "start" },
			{ role: "assistant", stopReason: "stop", content: [{ text: "complete" }] },
			{ role: "user", content: "next" },
		]);
	});

	it("下一次请求仍在准备上下文时收到停止，不能再调用模型", async () => {
		let stopResult: string | undefined;
		const run = await startCheckpointTurn({
			beforeNextRequest: () => {
				stopResult = run.session.requestStopAtCheckpoint(run.turnId);
			},
		});
		run.finishWithTools();
		await expect(run.active).resolves.toMatchObject({ status: "cancelled" });
		expect(stopResult).toBe("requested");
		expect(run.tools).toEqual(["first", "second"]);
		expect(run.contexts).toHaveLength(1);
	});

	it("下一轮凭证解析期间点发：废弃旧上下文，不向 Provider 发送过期请求", async () => {
		let handled = false;
		const run = await startCheckpointTurn({
			beforeNextProvider: async () => {
				if (handled) return;
				handled = true;
				await run.session.sendQueuedNow(id);
			},
		});
		const id = await run.enqueue("amend");
		run.finishWithTools();
		await expect(run.active).resolves.toMatchObject({ status: "completed", turnId: run.turnId });
		expect(run.contexts).toHaveLength(2);
		expect(run.contexts[1]?.at(-1)).toMatchObject({ role: "user", content: "amend" });
		expect(run.session.pendingMessageCount).toBe(0);
	});

	it("等待停止期间模型返回错误：保留真实错误，回合取消且不再请求", async () => {
		const run = await startCheckpointTurn();
		expect(run.session.requestStopAtCheckpoint(run.turnId)).toBe("requested");
		run.fail();
		await expect(run.active).resolves.toMatchObject({ status: "cancelled", turnId: run.turnId });
		expect(run.signal.aborted).toBe(false);
		expect(run.contexts).toHaveLength(1);
		const stored = await run.repository.load(run.session.id);
		expect(stored.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error", errorMessage: "offline" });
	});

	it("等待安全停止时再次强制取消会立即终止提供商流，保留未发送输入", async () => {
		const run = await startCheckpointTurn();
		const id = await run.enqueue("keep");
		expect(run.session.requestStopAtCheckpoint("old-turn")).toBe("stale");
		expect(run.session.listQueue().stopRequestedTurnId).toBeUndefined();
		expect(run.session.requestStopAtCheckpoint(run.turnId)).toBe("requested");
		expect(run.signal.aborted).toBe(false);
		const cancelling = run.session.cancel("user forced stop");
		expect(run.signal.aborted).toBe(true);
		await cancelling;
		await expect(run.active).resolves.toMatchObject({ status: "cancelled" });
		expect(run.contexts).toHaveLength(1);
		expect(run.session.listQueue()).toMatchObject({ paused: true, entries: [{ id }] });
		expect(run.session.listQueue().stopRequestedTurnId).toBeUndefined();
	});
});

function createFixture(options: { readonly blockRun?: boolean } = {}) {
	let completeRun = (_result: TurnResult = completedTurn("turn-run")) => {};
	const runResult = options.blockRun
		? new Promise<TurnResult>((resolve) => {
				completeRun = (result = completedTurn("turn-run")) => resolve(result);
			})
		: Promise.resolve(completedTurn("turn-run"));
	const runTurn = vi.fn<TurnPipeline["run"]>(() => runResult);
	const continueTurn = vi.fn(
		async (
			_identity: unknown,
			_signal: AbortSignal,
			_inputQueue: unknown,
			_context: readonly SessionContextRecord[] = [],
		) => completedTurn("turn-continuation"),
	);
	const recordContext = vi.fn(async () => {});
	const pipeline = {
		createSession: vi.fn(async (): Promise<StoredConversation> => conversation()),
		run: runTurn,
		continue: continueTurn,
		recordContext,
	} as unknown as TurnPipeline;
	return { pipeline, runTurn, continueTurn, recordContext, completeRun };
}

function userMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function contextRecord(text: string): SessionContextRecord {
	return {
		type: "test",
		content: [{ type: "text", text }],
		modelVisible: true,
	};
}

function inputRequest(text: string): SessionInputRequest {
	return { payload: { text }, displayText: text };
}

function deferredTurn() {
	let resolve!: (result: TurnResult) => void;
	const promise = new Promise<TurnResult>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function completedTurn(turnId: string): TurnResult {
	return {
		status: "completed",
		sessionId: "session",
		turnId,
		stopReason: "stop",
		messages: [],
	};
}

function abortedTurn(turnId: string): TurnResult {
	return {
		status: "cancelled",
		sessionId: "session",
		turnId,
		reason: "user stopped",
		messages: [],
	};
}

function conversation(): StoredConversation {
	return {
		sessionId: "session",
		createdAt: 1,
		version: 0,
		messages: [],
		events: [],
	};
}

function testModel(): Model<Api> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 4096,
	};
}

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 2,
	};
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

function recordedStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "start", partial: { ...message, content: [] } });
		stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
	});
	return stream;
}

// 只挂起第一个模型请求，后续请求自然完成；所有状态和历史均由真实 Kernel 产生。
async function startCheckpointTurn(
	options: {
		beforeNextRequest?: () => void;
		beforeQueuedInput?: () => void;
		beforeNextProvider?: () => Promise<void>;
	} = {},
) {
	const stream = new AssistantMessageEventStream();
	const contexts: Message[][] = [];
	const snapshots: SessionInputQueueSnapshot[] = [];
	const tools: string[] = [];
	let started!: (signal: AbortSignal) => void;
	const firstRequest = new Promise<AbortSignal>((resolve) => {
		started = resolve;
	});
	const harness = createRealSessionHarness({
		beforeNextRequest: options.beforeNextRequest,
		resolveApiKey: async () => {
			if (contexts.length) await options.beforeNextProvider?.();
			return undefined;
		},
		responses: (_model, context, options) => {
			contexts.push([...context.messages]);
			if (contexts.length > 1) return recordedStream(assistantMessage([{ type: "text", text: "done" }]));
			const signal = options?.signal;
			if (!signal) throw new Error("expected a provider cancellation signal");
			const partial = assistantMessage([{ type: "text", text: "partial" }]);
			stream.push({ type: "start", partial });
			signal.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }),
				{ once: true },
			);
			started(signal);
			return stream;
		},
		executeTool: async ({ step }) => {
			tools.push(String(step));
			return { content: [{ type: "text", text: `done:${step}` }] };
		},
		onQueueChange: (snapshot) => snapshots.push(snapshot),
		inputRequestPreparer: {
			prepare: async (request, context) => {
				if (context.queueing) options.beforeQueuedInput?.();
				return { action: "continue", input: { message: userMessage(request.displayText) } };
			},
		},
	});
	await harness.init();
	const { session } = harness;
	const active = session.sendRequest(inputRequest("start"));
	const signal = await firstRequest;
	const turnId = harness.events.find((event) => event.type === "turn.started")?.turnId;
	if (!turnId) throw new Error("expected turn.started before the first request");
	return {
		...harness,
		active,
		signal,
		turnId,
		contexts,
		snapshots,
		tools,
		async enqueue(text: string) {
			const receipt = await session.sendRequest(
				{ ...inputRequest(text), messageId: `message-${text}` },
				{ streamingBehavior: "followUp" },
			);
			if (receipt.status !== "queued" || !receipt.id) throw new Error("expected a queue receipt");
			return receipt.id;
		},
		fail() {
			stream.push({
				type: "error",
				reason: "error",
				error: { ...assistantMessage([], "error"), errorMessage: "offline" },
			});
		},
		finishText() {
			stream.push({ type: "done", reason: "stop", message: assistantMessage([{ type: "text", text: "complete" }]) });
		},
		finishWithTools() {
			const calls = [toolCall("a", "work", { step: "first" }), toolCall("b", "work", { step: "second" })];
			stream.push({ type: "done", reason: "toolUse", message: assistantMessage(calls, "toolUse") });
		},
	};
}

function createRealSessionHarness(options: {
	readonly beforeNextRequest?: () => void;
	readonly resolveApiKey?: () => Promise<undefined>;
	readonly inputRequestPreparer?: RuntimeSnapshot["inputRequestPreparer"];
	readonly responses: NonNullable<ConstructorParameters<typeof AgentCoreTurnEngine>[0]["streamFn"]>;
	readonly executeTool?: (input: Record<string, unknown>) => Promise<{ content: [{ type: "text"; text: string }] }>;
	readonly onQueueChange?: (snapshot: SessionInputQueueSnapshot) => void;
	readonly beforeAppend?: (nextEvents: readonly StoredSessionEvent[]) => Promise<void>;
}) {
	const conversations = new Map<string, StoredConversation>();
	const events: KernelEvent[] = [];
	const repository: ConversationRepository = {
		async create(input: CreateConversationInput): Promise<ConversationMetadata> {
			const stored: StoredConversation = {
				sessionId: input.sessionId,
				createdAt: input.createdAt,
				version: 0,
				messages: [],
				events: [],
			};
			conversations.set(input.sessionId, stored);
			return stored;
		},
		async load(sessionId: string): Promise<StoredConversation> {
			const stored = conversations.get(sessionId);
			if (!stored) throw new Error(`Conversation not found: ${sessionId}`);
			return stored;
		},
		async append(sessionId: string, expectedVersion: number, nextEvents: readonly StoredSessionEvent[]) {
			await options.beforeAppend?.(nextEvents);
			const stored = await this.load(sessionId);
			if (stored.version !== expectedVersion) {
				throw new Error(`Version mismatch: expected ${expectedVersion}, received ${stored.version}`);
			}
			const messages = [...stored.messages];
			for (const event of nextEvents) {
				if (event.type === "message.appended") messages.push(event.message);
				if (event.type === "context.appended" && event.record.modelVisible) {
					messages.push({ role: "user", content: event.record.content, timestamp: event.timestamp });
				}
			}
			const version = expectedVersion + nextEvents.length;
			conversations.set(sessionId, {
				...stored,
				version,
				messages,
				events: [...stored.events, ...nextEvents],
			});
			return { version };
		},
		async saveSnapshot() {},
		async close() {},
	};
	const eventSink: EventSink = {
		async publish(event) {
			events.push(event);
		},
	};
	let now = 100;
	const clock: Clock = { now: () => ++now };
	let turnCounter = 0;
	const idGenerator: IdGenerator = { next: () => `turn-${++turnCounter}` };
	const contextStrategy: ContextStrategy = {
		async prepare(input) {
			if (input.reason === "model_call" && input.modelCallIndex === 1) options.beforeNextRequest?.();
			return { messages: input.messages, estimatedTokens: input.messages.length * 10 };
		},
	};
	const snapshot: RuntimeSnapshot = {
		id: "snapshot-1",
		inputRequestPreparer: options.inputRequestPreparer,
		instructions: [{ id: "base", content: "You are helpful.", priority: 10 }],
		tools: new Map(
			options.executeTool
				? [
						[
							"work",
							{
								name: "work",
								label: "Work",
								description: "Work tool",
								inputSchema: Type.Object({ step: Type.String() }),
								execute: async ({ input }) => options.executeTool!(input),
							},
						],
					]
				: [],
		),
		contextProviders: [],
		observers: [],
		contextStrategy,
		toolPolicy: { authorize: async () => true },
		tokenBudget: 10_000,
		reservedOutputTokens: 1_000,
	};
	const pipeline = new TurnPipeline({
		repository,
		snapshotProvider: new StaticRuntimeSnapshotProvider(snapshot),
		turnEngine: new AgentCoreTurnEngine({
			model: testModel(),
			streamFn: options.responses,
			resolveApiKey: options.resolveApiKey,
		}),
		eventSink,
		clock,
		idGenerator,
	});
	const harness: {
		session: Awaited<ReturnType<typeof createAgentSession>>;
		repository: ConversationRepository;
		events: KernelEvent[];
		init: () => Promise<void>;
	} = {
		session: undefined as unknown as Awaited<ReturnType<typeof createAgentSession>>,
		repository,
		events,
		async init() {
			harness.session = await createAgentSession({
				id: "session-real",
				pipeline,
				onQueueChange: options.onQueueChange,
			});
		},
	};
	return harness;
}
