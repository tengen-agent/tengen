import { Type } from "@sinclair/typebox";
import {
	type AssistantMessage,
	LanguageModelStream,
	type Message,
	type ModelStreamResponse,
	type ToolCall,
} from "@tengen/ai";
import { describe, expect, it } from "vitest";
import { agentLoop } from "../src/agent-loop.js";
import { runAgentTurn } from "../src/engine/run-agent-turn.js";
import type { AgentExecutionEvent, AgentTurnRequest, RuntimeToolDefinition } from "../src/engine/types.js";
import { DEFAULT_MAX_PARALLEL_TOOL_CALLS, partitionToolCallWaves } from "../src/shared/tool-batch-scheduler.js";
import type { AgentEvent, AgentTool } from "../src/types.js";
import {
	createAssistantMessage,
	createModel,
	createUserMessage,
	identityConverter,
	MockAssistantStream,
} from "./support/agent-loop-fixtures.js";

const DEFAULT_LIMITS = {
	maxModelCalls: 10,
	maxToolCalls: 20,
	maxRecoveryAttempts: 1,
	checkpointTimeoutMs: 50,
} as const;

const labelSchema = Type.Object({ id: Type.String() });

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function createCounterBarrier(target: number): { readonly reached: Promise<void>; arrive(): void } {
	let count = 0;
	const done = deferred<void>();
	return {
		reached: done.promise,
		arrive() {
			count += 1;
			if (count >= target) done.resolve();
		},
	};
}

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	};
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

function modelResponse(message: AssistantMessage): ModelStreamResponse {
	const stream = new LanguageModelStream();
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
		stream.end(message);
	});
	return { events: stream, result: stream.result() };
}

function createBaseRequest(
	responses: readonly ModelStreamResponse[],
	onModelContext?: (messages: readonly Message[]) => void,
): AgentTurnRequest {
	let callIndex = 0;
	return {
		messages: [{ role: "user", content: "run tools", timestamp: 0 }],
		limits: DEFAULT_LIMITS,
		signal: new AbortController().signal,
		resolveTools: async () => [],
		toolPolicy: { authorize: async () => undefined },
		resolveModelCall: async ({ messages }) => {
			onModelContext?.(messages);
			const response = responses[callIndex];
			callIndex += 1;
			if (!response) throw new Error("Unexpected model call");
			return { callId: `call-${callIndex}`, snapshotId: "snap-1", response };
		},
	};
}

describe("partitionToolCallWaves", () => {
	it.each([
		["empty batch", [], []],
		[
			"mixed parallel, barrier, parallel",
			["read1", "read2", "bash1", "edit1", "grep1", "grep2"],
			[
				{ mode: "parallel", calls: ["read1", "read2", "bash1"] },
				{ mode: "serial", calls: ["edit1"] },
				{ mode: "parallel", calls: ["grep1", "grep2"] },
			],
		],
		[
			"consecutive serial barriers remain isolated",
			["edit1", "write1", "read1", "edit2"],
			[
				{ mode: "serial", calls: ["edit1"] },
				{ mode: "serial", calls: ["write1"] },
				{ mode: "parallel", calls: ["read1"] },
				{ mode: "serial", calls: ["edit2"] },
			],
		],
		["all parallel", ["read1", "grep1", "bash1"], [{ mode: "parallel", calls: ["read1", "grep1", "bash1"] }]],
	] as const)("partitions %s", (_label, calls, expected) => {
		const parallelNames = new Set(["read1", "read2", "bash1", "grep1", "grep2"]);
		const waves = partitionToolCallWaves(calls, (call) => parallelNames.has(call));
		expect(waves).toEqual(expected);
	});
});

describe("wave-based parallel and barrier tool scheduling", () => {
	it("runs [read, read, bash] in parallel, isolates [edit] as a barrier, then runs [grep, grep] in parallel", async () => {
		const wave1Started = createCounterBarrier(3);
		const wave3Started = createCounterBarrier(2);
		const gates = new Map<string, Deferred<string>>([
			["r1", deferred()],
			["r2", deferred()],
			["b1", deferred()],
			["e1", deferred()],
			["g1", deferred()],
			["g2", deferred()],
		]);
		const startedOrder: string[] = [];
		const finishedOrder: string[] = [];

		const makeTool = (
			name: string,
			supportsParallelToolCalls: boolean,
		): RuntimeToolDefinition<typeof labelSchema> => ({
			name,
			description: name,
			inputSchema: labelSchema,
			supportsParallelToolCalls,
			async execute(input) {
				startedOrder.push(input.id);
				if (input.id === "r1" || input.id === "r2" || input.id === "b1") wave1Started.arrive();
				if (input.id === "g1" || input.id === "g2") wave3Started.arrive();
				const output = await gates.get(input.id)!.promise;
				finishedOrder.push(input.id);
				return { content: [{ type: "text", text: output }], details: { id: input.id } };
			},
		});

		const firstAssistant = assistant(
			[
				toolCall("tc-r1", "read", { id: "r1" }),
				toolCall("tc-r2", "read", { id: "r2" }),
				toolCall("tc-b1", "bash", { id: "b1" }),
				toolCall("tc-e1", "edit", { id: "e1" }),
				toolCall("tc-g1", "grep", { id: "g1" }),
				toolCall("tc-g2", "grep", { id: "g2" }),
			],
			"toolUse",
		);
		const secondAssistant = assistant([{ type: "text", text: "all done" }]);
		const modelContexts: Message[][] = [];
		const observedEvents: AgentExecutionEvent[] = [];

		const run = runAgentTurn({
			...createBaseRequest([modelResponse(firstAssistant), modelResponse(secondAssistant)], (messages) => {
				modelContexts.push([...messages]);
			}),
			observer: (event) => observedEvents.push(event),
			resolveTools: async () => [
				makeTool("read", true),
				makeTool("bash", true),
				makeTool("edit", false),
				makeTool("grep", true),
			],
		});

		// Wave 1 (read1, read2, bash1) must all start concurrently before edit starts.
		await wave1Started.reached;
		expect(startedOrder).toEqual(["r1", "r2", "b1"]);

		// Complete Wave 1 out of order (b1 -> r2 -> r1).
		gates.get("b1")!.resolve("bash-ok");
		gates.get("r2")!.resolve("read2-ok");
		gates.get("r1")!.resolve("read1-ok");

		// Wait until edit starts; grep tools must still be blocked behind the edit barrier.
		await viWaitFor(() => startedOrder.includes("e1"));
		expect(startedOrder).toEqual(["r1", "r2", "b1", "e1"]);
		expect(finishedOrder.slice(0, 3)).toEqual(["b1", "r2", "r1"]);

		// Release the edit barrier -> Wave 3 (grep1, grep2) starts concurrently.
		gates.get("e1")!.resolve("edit-ok");
		await wave3Started.reached;
		expect(startedOrder).toEqual(["r1", "r2", "b1", "e1", "g1", "g2"]);

		// Complete Wave 3 out of order (g2 -> g1).
		gates.get("g2")!.resolve("grep2-ok");
		gates.get("g1")!.resolve("grep1-ok");

		const result = await run.result;
		expect(result.status).toBe("completed");
		expect(result.toolCalls).toBe(6);

		// Real-time tool_execution_finish events reflect actual completion order.
		const finishIds = observedEvents
			.filter(
				(event): event is Extract<AgentExecutionEvent, { type: "tool_execution_finish" }> =>
					event.type === "tool_execution_finish",
			)
			.map((event) => event.call.id);
		expect(finishIds).toEqual(["tc-b1", "tc-r2", "tc-r1", "tc-e1", "tc-g2", "tc-g1"]);

		// Model-visible ToolResultMessages strictly preserve assistant toolCall source order.
		const secondCallToolResults = modelContexts[1]
			?.filter((message): message is Extract<Message, { role: "toolResult" }> => message.role === "toolResult")
			.map((message) => message.toolCallId);
		expect(secondCallToolResults).toEqual(["tc-r1", "tc-r2", "tc-b1", "tc-e1", "tc-g1", "tc-g2"]);
	});

	it("enforces maxParallelToolCalls concurrency cap within a parallel wave", async () => {
		let inFlight = 0;
		let peakInFlight = 0;
		const gates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()];
		const firstTwoStarted = createCounterBarrier(2);
		const allFourStarted = createCounterBarrier(4);

		const parallelTool: RuntimeToolDefinition<typeof labelSchema> = {
			name: "read",
			description: "read",
			inputSchema: labelSchema,
			supportsParallelToolCalls: true,
			async execute(input) {
				const idx = Number(input.id);
				inFlight += 1;
				peakInFlight = Math.max(peakInFlight, inFlight);
				firstTwoStarted.arrive();
				allFourStarted.arrive();
				await gates[idx]!.promise;
				inFlight -= 1;
				return { content: [{ type: "text", text: input.id }], details: {} };
			},
		};

		const firstAssistant = assistant(
			[
				toolCall("c0", "read", { id: "0" }),
				toolCall("c1", "read", { id: "1" }),
				toolCall("c2", "read", { id: "2" }),
				toolCall("c3", "read", { id: "3" }),
			],
			"toolUse",
		);
		const run = runAgentTurn({
			...createBaseRequest([
				modelResponse(firstAssistant),
				modelResponse(assistant([{ type: "text", text: "ok" }])),
			]),
			limits: { ...DEFAULT_LIMITS, maxParallelToolCalls: 2 },
			resolveTools: async () => [parallelTool],
		});

		await firstTwoStarted.reached;
		await Promise.resolve();
		expect(inFlight).toBe(2);
		expect(peakInFlight).toBe(2);

		gates[0]!.resolve();
		gates[1]!.resolve();
		await allFourStarted.reached;
		expect(peakInFlight).toBe(2);

		gates[2]!.resolve();
		gates[3]!.resolve();
		const result = await run.result;
		expect(result.status).toBe("completed");
		expect(DEFAULT_MAX_PARALLEL_TOOL_CALLS).toBe(8);
	});

	it("isolates individual tool failures inside a parallel wave without cancelling sibling calls", async () => {
		const bothStarted = createCounterBarrier(2);
		const slowGate = deferred<string>();
		const tool: RuntimeToolDefinition<typeof labelSchema> = {
			name: "read",
			description: "read",
			inputSchema: labelSchema,
			supportsParallelToolCalls: true,
			async execute(input) {
				bothStarted.arrive();
				if (input.id === "boom") throw new Error("boom failure");
				return { content: [{ type: "text", text: await slowGate.promise }], details: {} };
			},
		};

		const modelContexts: Message[][] = [];
		const firstAssistant = assistant(
			[toolCall("c-boom", "read", { id: "boom" }), toolCall("c-ok", "read", { id: "ok" })],
			"toolUse",
		);
		const run = runAgentTurn({
			...createBaseRequest(
				[modelResponse(firstAssistant), modelResponse(assistant([{ type: "text", text: "done" }]))],
				(m) => {
					modelContexts.push([...m]);
				},
			),
			resolveTools: async () => [tool],
		});

		await bothStarted.reached;
		slowGate.resolve("sibling succeeded");
		const result = await run.result;
		expect(result.status).toBe("completed");

		const toolResults = modelContexts[1]?.filter(
			(message): message is Extract<Message, { role: "toolResult" }> => message.role === "toolResult",
		);
		expect(toolResults).toEqual([
			expect.objectContaining({ toolCallId: "c-boom", isError: true }),
			expect.objectContaining({ toolCallId: "c-ok", isError: false }),
		]);
	});

	it("checks steering after a parallel wave and skips subsequent barrier and parallel waves", async () => {
		const executed: string[] = [];
		const readTool: RuntimeToolDefinition<typeof labelSchema> = {
			name: "read",
			description: "read",
			inputSchema: labelSchema,
			supportsParallelToolCalls: true,
			async execute(input) {
				executed.push(input.id);
				return { content: [{ type: "text", text: input.id }], details: {} };
			},
		};
		const editTool: RuntimeToolDefinition<typeof labelSchema> = {
			name: "edit",
			description: "edit",
			inputSchema: labelSchema,
			supportsParallelToolCalls: false,
			async execute(input) {
				executed.push(input.id);
				return { content: [{ type: "text", text: input.id }], details: {} };
			},
		};

		let steeringCalls = 0;
		const modelContexts: Message[][] = [];
		const firstAssistant = assistant(
			[
				toolCall("c-r1", "read", { id: "r1" }),
				toolCall("c-r2", "read", { id: "r2" }),
				toolCall("c-e1", "edit", { id: "e1" }),
				toolCall("c-r3", "read", { id: "r3" }),
			],
			"toolUse",
		);
		const run = runAgentTurn({
			...createBaseRequest(
				[modelResponse(firstAssistant), modelResponse(assistant([{ type: "text", text: "steered" }]))],
				(m) => {
					modelContexts.push([...m]);
				},
			),
			resolveTools: async () => [readTool, editTool],
			takeSteeringMessages: async () => {
				steeringCalls += 1;
				// First call is pre-model-call; second call is immediately after Wave 1 ([r1, r2]).
				return steeringCalls === 2 ? [{ role: "user", content: "stop before edit", timestamp: 2 }] : [];
			},
		});

		const result = await run.result;
		expect(result.status).toBe("completed");
		expect(executed).toEqual(["r1", "r2"]);

		const toolResults = modelContexts[1]?.filter(
			(message): message is Extract<Message, { role: "toolResult" }> => message.role === "toolResult",
		);
		expect(toolResults?.map((item) => [item.toolCallId, item.isError])).toEqual([
			["c-r1", false],
			["c-r2", false],
			["c-e1", true],
			["c-r3", true],
		]);
	});

	it("aborts in-flight parallel tools and never starts subsequent waves", async () => {
		const controller = new AbortController();
		const wave1Started = createCounterBarrier(2);
		const abortedSignals: string[] = [];
		let editRan = false;

		const readTool: RuntimeToolDefinition<typeof labelSchema> = {
			name: "read",
			description: "read",
			inputSchema: labelSchema,
			supportsParallelToolCalls: true,
			async execute(input, ctx) {
				wave1Started.arrive();
				return await new Promise((_resolve, reject) => {
					ctx.signal.addEventListener(
						"abort",
						() => {
							abortedSignals.push(input.id);
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			},
		};
		const editTool: RuntimeToolDefinition<typeof labelSchema> = {
			name: "edit",
			description: "edit",
			inputSchema: labelSchema,
			supportsParallelToolCalls: false,
			async execute() {
				editRan = true;
				return { content: [{ type: "text", text: "edited" }], details: {} };
			},
		};

		const firstAssistant = assistant(
			[
				toolCall("c-r1", "read", { id: "r1" }),
				toolCall("c-r2", "read", { id: "r2" }),
				toolCall("c-e1", "edit", { id: "e1" }),
			],
			"toolUse",
		);
		const run = runAgentTurn({
			...createBaseRequest([modelResponse(firstAssistant)]),
			signal: controller.signal,
			resolveTools: async () => [readTool, editTool],
		});

		await wave1Started.reached;
		controller.abort("user cancelled");

		const result = await run.result;
		expect(result.status).toBe("aborted");
		expect(abortedSignals.sort()).toEqual(["r1", "r2"]);
		expect(editRan).toBe(false);
	});

	it("rejects invalid maxParallelToolCalls limits", () => {
		expect(() =>
			runAgentTurn({
				...createBaseRequest([]),
				limits: { ...DEFAULT_LIMITS, maxParallelToolCalls: 0 },
			}),
		).toThrow(RangeError);
	});

	it("matches wave parallelism and ordered message_end semantics in classic agentLoop", async () => {
		const wave1Started = createCounterBarrier(2);
		const r1Gate = deferred<string>();
		const r2Gate = deferred<string>();
		const started: string[] = [];

		const readTool: AgentTool<typeof labelSchema> = {
			name: "read",
			label: "read",
			description: "read",
			parameters: labelSchema,
			supportsParallelToolCalls: true,
			async execute(_id, params) {
				started.push(params.id);
				wave1Started.arrive();
				const text = await (params.id === "r1" ? r1Gate.promise : r2Gate.promise);
				return { content: [{ type: "text", text }], details: {} };
			},
		};
		const editTool: AgentTool<typeof labelSchema> = {
			name: "edit",
			label: "edit",
			description: "edit",
			parameters: labelSchema,
			supportsParallelToolCalls: false,
			async execute(_id, params) {
				started.push(params.id);
				return { content: [{ type: "text", text: params.id }], details: {} };
			},
		};

		const first = createAssistantMessage(
			[
				toolCall("tc-r1", "read", { id: "r1" }),
				toolCall("tc-r2", "read", { id: "r2" }),
				toolCall("tc-e1", "edit", { id: "e1" }),
			],
			"toolUse",
		);
		const second = createAssistantMessage([{ type: "text", text: "done" }]);
		let streamCall = 0;
		const stream = agentLoop(
			[createUserMessage("go")],
			{ systemPrompt: "", messages: [], tools: [readTool, editTool] },
			{
				model: createModel(),
				convertToLlm: identityConverter,
			},
			undefined,
			() => {
				const mock = new MockAssistantStream();
				const msg = streamCall === 0 ? first : second;
				streamCall += 1;
				queueMicrotask(() => {
					mock.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
					mock.end();
				});
				return mock;
			},
		);

		const events: AgentEvent[] = [];
		const consuming = (async () => {
			for await (const event of stream) events.push(event);
		})();

		await wave1Started.reached;
		expect(started).toEqual(["r1", "r2"]);
		// Finish r2 before r1 to prove real-time end events vs ordered message_end.
		r2Gate.resolve("two");
		r1Gate.resolve("one");

		await consuming;
		const toolEndIds = events
			.filter(
				(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
					event.type === "tool_execution_end",
			)
			.map((event) => event.toolCallId);
		const toolResultMessageIds = events
			.filter(
				(event): event is Extract<AgentEvent, { type: "message_end" }> =>
					event.type === "message_end" && event.message.role === "toolResult",
			)
			.map((event) => (event.message as Extract<Message, { role: "toolResult" }>).toolCallId);

		expect(toolEndIds).toEqual(["tc-r2", "tc-r1", "tc-e1"]);
		expect(toolResultMessageIds).toEqual(["tc-r1", "tc-r2", "tc-e1"]);
	});
});

async function viWaitFor(condition: () => boolean, maxTicks = 50): Promise<void> {
	for (let tick = 0; tick < maxTicks; tick += 1) {
		if (condition()) return;
		await Promise.resolve();
	}
	if (!condition()) throw new Error("Timed out waiting for condition");
}
