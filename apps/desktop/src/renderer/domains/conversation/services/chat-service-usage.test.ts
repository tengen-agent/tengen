// @vitest-environment jsdom

import { createConversationFeedState } from "@shared/store/chat-atoms";
import type { AssistantMessage, Usage } from "@tengen/ai";
import type { HistoryEntry, SessionEvent } from "@tengen/runtime-core";
import { describe, expect, it } from "vitest";
import { fullHistoryToChat, historyToChat } from "./chat-service";
import { reduceConversationFeed } from "./conversation-feed";

describe("chat message usage projection", () => {
	it("keeps ordinary conversation tool calls and their raw results in the UI block", () => {
		const assistantWithTool = assistant("done", usage({}));
		assistantWithTool.content = [
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
			{ type: "text", text: "done" },
		];
		const history = [
			{ role: "user", content: "read README" },
			{ role: "assistant", content: assistantWithTool.content, usage: assistantWithTool.usage },
			{
				role: "toolResult",
				toolCallId: "call-1",
				content: [{ type: "text", text: "raw file contents" }],
				isError: false,
			},
		] satisfies Parameters<typeof historyToChat>[0];
		const live = historyToChat(history);
		expect(live[1]).toMatchObject({
			kind: "agent",
			blocks: expect.arrayContaining([
				expect.objectContaining({ type: "tool_call", toolCallId: "call-1", result: "raw file contents" }),
			]),
		});

		const persisted = fullHistoryToChat([
			{ type: "message", entryId: "user", message: { role: "user", content: "read README", timestamp: 1 } },
			{ type: "message", entryId: "assistant", message: assistantWithTool },
			{
				type: "message",
				entryId: "result",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "raw file contents" }],
					isError: false,
					timestamp: 2,
				},
			},
		]);
		expect(persisted[1]).toMatchObject({
			kind: "agent",
			blocks: expect.arrayContaining([expect.objectContaining({ type: "tool_call", result: "raw file contents" })]),
		});
	});

	it("keeps every model-call usage when history assistant messages merge into one turn", () => {
		const first = usage({ input: 20, cacheRead: 70, cacheWrite: 10, cacheUsageReporting: "read-write" });
		const second = usage({ input: 50, cacheRead: 50, cacheUsageReporting: "read-only" });

		const messages = historyToChat([
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "working" }], usage: first },
			{ role: "assistant", content: [{ type: "text", text: "done" }], usage: second },
		]);

		expect(messages).toHaveLength(2);
		expect(messages[1]).toMatchObject({ kind: "agent", usages: [first, second] });
	});

	it("restores long multi-call turns without replacing recorded user times or the first model", () => {
		const entries: HistoryEntry[] = [];
		for (let i = 0; i < 2_000; i++) {
			const turnId = `turn-${i}`;
			entries.push({
				type: "message",
				entryId: `u-${i}`,
				turnId,
				message: { role: "user", content: "question", timestamp: i },
			});
			for (let j = 0; j < 5; j++) {
				entries.push({
					type: "message",
					turnId,
					message: { ...assistant("part", usage({ input: j })), model: `model-${i}-${j}` },
				});
			}
			entries.push({
				type: "assistant_turn_timing",
				timing: { startedAt: i + 10, endedAt: i + 15, durationMs: 5 },
				timestamp: new Date(i + 15).toISOString(),
			});
		}
		const items = fullHistoryToChat(entries);
		expect(items).toHaveLength(4_000);
		for (const i of [0, 1000, 1999]) {
			expect(items[2 * i]).toMatchObject({ kind: "user", timestamp: i, model: { id: `model-${i}-0` } });
			expect(items[2 * i + 1]).toMatchObject({
				kind: "agent",
				startedAt: i + 10,
				endedAt: i + 15,
				usages: Array.from({ length: 5 }, (_, input) => ({ input })),
			});
		}
	});

	it("projects persisted full history and live final messages with the same usage shape", () => {
		const first = usage({ input: 20, cacheRead: 70, cacheWrite: 10, cacheUsageReporting: "read-write" });
		const second = usage({ input: 50, cacheRead: 50, cacheUsageReporting: "read-only" });
		const entries: HistoryEntry[] = [
			{ type: "message", entryId: "user-1", message: { role: "user", content: "hello", timestamp: 1 } },
			{ type: "message", entryId: "assistant-1", message: assistant("working", first) },
			{ type: "message", entryId: "assistant-2", message: assistant("done", second) },
		];

		expect(fullHistoryToChat(entries)[1]).toMatchObject({ kind: "agent", usages: [first, second] });

		const done = (message: AssistantMessage, modelCallIndex: number): SessionEvent =>
			({
				schemaVersion: 1,
				sessionId: "runtime-1",
				eventId: `done-${modelCallIndex}`,
				timestamp: 3,
				channel: "assistant",
				source: "agent",
				turnId: "turn-1",
				modelCallIndex,
				type: "done",
				reason: "stop",
				message,
			}) as SessionEvent;
		const live = reduceConversationFeed(createConversationFeedState(), {
			type: "runtime.events",
			events: [done(assistant("working", first), 0), done(assistant("done", second), 1)],
		});
		expect(live.items[0]).toMatchObject({ kind: "agent", usages: [first, second] });
	});
});

function assistant(text: string, messageUsage: Usage): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: messageUsage,
		stopReason: "stop",
		timestamp: 2,
	};
}

function usage(overrides: Partial<Usage>): Usage {
	const input = overrides.input ?? 0;
	const output = overrides.output ?? 0;
	const cacheRead = overrides.cacheRead ?? 0;
	const cacheWrite = overrides.cacheWrite ?? 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: overrides.totalTokens ?? input + output + cacheRead + cacheWrite,
		cacheUsageReporting: overrides.cacheUsageReporting,
		cost: overrides.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
