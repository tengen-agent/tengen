import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	EventStream,
	type Message,
	type Model,
} from "@tengen/ai";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactionPreparation, CompactionSettings } from "../../src/compaction/index.js";
import type { CodingAgentRuntimeModelSource } from "../../src/public-api/host-services.js";
import { createCodingAgentRuntimeComposition } from "../fixtures/conversation-persistence.js";

/**
 * Provider prompt caches only hit when a request starts with the bytes of the previous one. Until a
 * compaction actually lands, every model request must extend the previous request unchanged.
 */
describe("model request prefix stability", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it("only appends to the previous request while the context stays below the compaction threshold", async () => {
		const requests = await recordRequests({
			settings: { enabled: true, keepRecentTokens: 1, reserveTokens: 1_000, minFreePercent: 10 },
			reportedInputTokens: 500,
		});

		expectAppendOnly(requests);
	});

	it("only appends to the previous request while an automatic compaction has not landed", async () => {
		const requests = await recordRequests({
			settings: { enabled: true, keepRecentTokens: 1_000_000, reserveTokens: 7_000, minFreePercent: 90 },
			reportedInputTokens: 5_000,
		});

		expectAppendOnly(requests);
	});

	it("asks for the automatic compaction summary as a continuation of the cached conversation", async () => {
		const requests = await recordRequests({
			// Threshold 3,000 tokens; the conversation, the request and a 4,000-token answer still fit in 8,000.
			settings: { enabled: true, keepRecentTokens: 0, reserveTokens: 5_000, minFreePercent: 90 },
			reportedInputTokens: 3_100,
			useDefaultCompaction: true,
			prompts: ["first task", "second task"],
		});

		const summaryRequestIndex = requests.findIndex(isSummaryRequest);
		const [firstTurn, summaryRequest, secondTurn] = requests;
		expect(summaryRequestIndex).toBe(1);
		expect(summaryRequest?.systemPrompt).toBe(firstTurn?.systemPrompt);
		expect(summaryRequest?.tools).toEqual(firstTurn?.tools);
		expect(summaryRequest?.messages.slice(0, firstTurn?.messages.length).map(withoutUsage)).toEqual(
			firstTurn?.messages.map(withoutUsage),
		);
		expect(JSON.stringify(secondTurn?.messages[0])).toContain("Ship the compaction fix");
	});

	const fork: Message[] = [{ role: "user", content: "parent-only background", timestamp: 1 }];
	const forkSettings = { enabled: true, keepRecentTokens: 0, reserveTokens: 5_000, minFreePercent: 90 };

	it("summarizes the inherited snapshot once and never restores it on follow-up child turns", async () => {
		const summaries: CompactionPreparation[] = [];
		const requests = await recordRequests({
			settings: forkSettings,
			reportedInputTokens: 6_000,
			forkContextMessages: fork,
			summaries,
		});
		expect(JSON.stringify(requests[0]?.messages)).toContain("parent-only background");
		expect(summaries[0]?.messagesToSummarize).toContainEqual(fork[0]);
		for (const request of requests.slice(1)) {
			const messages = JSON.stringify(request.messages);
			expect(messages).toContain("condensed background");
			expect(messages).not.toContain("parent-only background");
		}
		expect(JSON.stringify(requests[2]?.messages)).toContain("second task");
		expect(summaries).toHaveLength(1);
	});

	it("keeps the tool call and result but not the inherited snapshot in the same turn", async () => {
		const summaries: CompactionPreparation[] = [];
		const requests = await recordRequests({
			settings: forkSettings,
			reportedInputTokens: 6_000,
			forkContextMessages: fork,
			summaries,
			prompts: ["check the time"],
			callToolFirst: true,
		});
		expect(requests).toHaveLength(2);
		const next = requests[1]?.messages;
		expect(JSON.stringify(next)).toContain("condensed background");
		expect(JSON.stringify(next)).not.toContain("parent-only background");
		expect(next?.slice(-2)).toMatchObject([
			{ role: "assistant", content: [{ type: "toolCall", id: "clock" }] },
			{ role: "toolResult", toolCallId: "clock", isError: false },
		]);
	});

	it("can compact an oversized fork before the first model call without losing the child task", async () => {
		const summaries: CompactionPreparation[] = [];
		const requests = await recordRequests({
			settings: { ...forkSettings, keepRecentTokens: 1_000 },
			reportedInputTokens: 100,
			forkContextMessages: [{ role: "user", content: "parent-only background".repeat(1_200), timestamp: 1 }],
			summaries,
			prompts: ["child task"],
		});
		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.tokensBefore).toBeGreaterThan(5_500);
		const messages = JSON.stringify(requests[0]?.messages);
		expect(messages).toContain("condensed background");
		expect(messages).toContain("child task");
		expect(messages).not.toContain("parent-only background");
	});

	it("compacts again after enough new child work without re-summarizing the raw fork", async () => {
		const summaries: CompactionPreparation[] = [];
		await recordRequests({
			settings: forkSettings,
			reportedInputTokens: 6_000,
			forkContextMessages: fork,
			summaries,
			prompts: ["first task", "next task".repeat(500), "continue"],
		});
		expect(summaries[1]?.previousSummary).toContain("condensed background");
		expect(summaries[1]?.messagesToSummarize).not.toContainEqual(fork[0]);
		expect(JSON.stringify(summaries[1]?.turnPrefixMessages)).toContain("next task");
	});

	it("replaces the fork after manual compaction even with automatic compaction disabled", async () => {
		const summaries: CompactionPreparation[] = [];
		const requests = await recordRequests({
			settings: { ...forkSettings, enabled: false },
			reportedInputTokens: 100,
			forkContextMessages: fork,
			summaries,
			manualAfterFirst: true,
		});
		expect(summaries[0]?.messagesToSummarize).toContainEqual(fork[0]);
		expect(JSON.stringify(requests[1]?.messages)).toContain("condensed background");
		expect(JSON.stringify(requests[1]?.messages)).not.toContain("parent-only background");
	});

	it("keeps inherited history until a summary is successfully committed", async () => {
		const requests = await recordRequests({
			settings: forkSettings,
			reportedInputTokens: 6_000,
			forkContextMessages: fork,
		});
		expectAppendOnly(requests);
		expect(
			requests[2]?.messages.filter((message) => JSON.stringify(message).includes("parent-only background")),
		).toHaveLength(1);
	});

	async function recordRequests(options: {
		readonly forkContextMessages?: readonly Message[];
		readonly summaries?: CompactionPreparation[];
		readonly manualAfterFirst?: boolean;
		readonly callToolFirst?: boolean;
		readonly settings: CompactionSettings;
		readonly reportedInputTokens: number;
		readonly useDefaultCompaction?: boolean;
		readonly prompts?: readonly string[];
	}): Promise<Context[]> {
		const conversationDir = await mkdtemp(join(tmpdir(), "request-prefix-"));
		cleanups.push(() => rm(conversationDir, { recursive: true, force: true }));
		const requests: Context[] = [];
		const composition = await createCodingAgentRuntimeComposition({
			conversationDir,
			modelRegistry: modelRegistry(),
			initialModel: MODEL,
			initialThinkingLevel: "off",
			activation: { mode: "explicit", toolNames: options.callToolFirst ? ["current_time"] : [] },
			resolveCompactionSettings: () => options.settings,
			...(options.useDefaultCompaction
				? {}
				: {
						generateCompaction: async (preparation: CompactionPreparation) => {
							if (options.summaries) {
								options.summaries.push(preparation);
								return {
									summary: "condensed background",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
								};
							}
							throw new Error("compaction is unavailable in this test");
						},
					}),
			streamFn: (_model, context) => {
				requests.push(structuredClone(context));
				const text = isSummaryRequest(context)
					? "<summary>## Primary Goal\nShip the compaction fix for the long-running task.\n\n## Next Steps\n1. Run the second task.</summary>"
					: `answer ${requests.length}`;
				const message = assistantMessage(text, options.reportedInputTokens);
				if (options.callToolFirst && requests.length === 1) {
					message.stopReason = "toolUse";
					message.content = [{ type: "toolCall", id: "clock", name: "current_time", arguments: {} }];
				}
				return new RecordedAssistantStream(message);
			},
		});
		cleanups.push(() => composition.dispose());
		const session = await composition.createSession({
			sessionId: "prefix",
			cwd: conversationDir,
			forkContextMessages: options.forkContextMessages,
		});
		cleanups.push(() => session.dispose());
		for (const text of options.prompts ?? ["first task", "second task", "third task"]) {
			await expect(session.prompt({ text })).resolves.toMatchObject({ status: "completed" });
			if (options.manualAfterFirst && requests.length === 1) await session.compact();
		}
		return requests;
	}
});

function expectAppendOnly(requests: readonly Context[]): void {
	expect(requests).toHaveLength(3);
	for (let index = 1; index < requests.length; index += 1) {
		const previous = requests[index - 1] as Context;
		const next = requests[index] as Context;
		expect(next.systemPrompt).toBe(previous.systemPrompt);
		expect(next.tools).toEqual(previous.tools);
		expect(next.messages.length).toBeGreaterThan(previous.messages.length);
		expect(next.messages.slice(0, previous.messages.length).map(withoutUsage)).toEqual(
			previous.messages.map(withoutUsage),
		);
	}
}

function isSummaryRequest(context: Context): boolean {
	return JSON.stringify(context.messages.at(-1)?.content).includes("CONTEXT COMPACTION REQUEST");
}

/** Usage is local accounting that providers never receive. */
function withoutUsage(message: Message): Message {
	if (message.role !== "assistant") return message;
	const { usage: _usage, ...rest } = message;
	return rest as Message;
}

class RecordedAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor(message: AssistantMessage) {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected assistant event");
			},
		);
		const reason = message.stopReason === "toolUse" ? "toolUse" : "stop";
		queueMicrotask(() => this.push({ type: "done", reason, message }));
	}
}

function modelRegistry(): CodingAgentRuntimeModelSource {
	return {
		refresh() {},
		getAvailable: () => [MODEL],
		find: (provider, modelId) => (provider === MODEL.provider && modelId === MODEL.id ? MODEL : undefined),
		getApiKey: async () => "test-key",
		setServerToken() {},
		loadRemoteModels: async () => undefined,
	};
}

function assistantMessage(text: string, inputTokens: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: inputTokens,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: inputTokens + 10,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const MODEL: Model<Api> = {
	id: "recorded-model",
	name: "Recorded Model",
	api: "openai-responses",
	provider: "test",
	baseUrl: "https://example.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_000,
	maxTokens: 1_000,
};
