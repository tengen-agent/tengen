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

function createRealSessionHarness(options: {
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
			return { messages: input.messages, estimatedTokens: input.messages.length * 10 };
		},
	};
	const snapshot: RuntimeSnapshot = {
		id: "snapshot-1",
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
