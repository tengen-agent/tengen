import type { AssistantMessage } from "@tengen/ai";
import { describe, expect, it } from "vitest";
import { projectConversationAgentMessage, reduceConversationToolExecutionEvent } from "./conversation-projection";

describe("projectConversationAgentMessage", () => {
	it("projects persisted assistant content and execution metadata through the shared block model", () => {
		const message = {
			role: "assistant",
			content: [
				{ type: "text", text: "before" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
				{ type: "text", text: "after" },
			],
		} as unknown as AssistantMessage;
		const projected = projectConversationAgentMessage({
			message,
			messageId: "message-1",
			executions: [
				{
					messageId: "message-1",
					toolCallId: "call-1",
					toolName: "read",
					args: { path: "README.md" },
					result: { content: [{ type: "text", text: "contents" }] },
					isError: false,
				},
			],
		});

		expect(projected.kind).toBe("agent");
		if (projected.kind !== "agent") return;
		expect(projected.blocks.map((block) => block.type)).toEqual(["text", "tool_call", "text"]);
		expect(projected.blocks[1]).toMatchObject({
			type: "tool_call",
			toolCallId: "call-1",
			status: "success",
			result: "contents",
		});
	});

	it("projects a failed persisted assistant and settles unfinished tools as errors", () => {
		const message = {
			...({ role: "assistant" } as AssistantMessage),
			stopReason: "error",
			content: [
				{ type: "text", text: "partial" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
			],
		} as AssistantMessage;

		const projected = projectConversationAgentMessage({ message, messageId: "failed-message" });

		expect(projected).toMatchObject({
			kind: "agent",
			phase: "failed",
			text: "partial",
			blocks: expect.arrayContaining([
				expect.objectContaining({ type: "tool_call", toolCallId: "call-1", status: "error" }),
			]),
		});
	});

	it("updates Team tool streamingOutput on update events and clears it on end", () => {
		const started = reduceConversationToolExecutionEvent(undefined, {
			type: "conversation.tool-execution",
			conversationId: "conv-1",
			messageId: "msg-1",
			turnId: "turn-1",
			author: { kind: "agent", id: "member-1" },
			sequence: 1,
			timestamp: 100,
			event: {
				type: "start",
				toolCallId: "call-stream",
				toolName: "bash",
				args: { command: "bun test" },
				startedAt: 100,
			},
		});
		const updated = reduceConversationToolExecutionEvent(started, {
			type: "conversation.tool-execution",
			conversationId: "conv-1",
			messageId: "msg-1",
			turnId: "turn-1",
			author: { kind: "agent", id: "member-1" },
			sequence: 2,
			timestamp: 120,
			event: {
				type: "update",
				toolCallId: "call-stream",
				toolName: "bash",
				partialResult: { content: [{ type: "text", text: "step 1\nstep 2" }] },
			},
		});
		expect(updated.message.blocks[0]).toMatchObject({
			type: "tool_call",
			status: "pending",
			streamingOutput: "step 1\nstep 2",
		});
		expect(
			updated.message.blocks[0]?.type === "tool_call" ? updated.message.blocks[0].result : undefined,
		).toBeUndefined();

		const ended = reduceConversationToolExecutionEvent(updated, {
			type: "conversation.tool-execution",
			conversationId: "conv-1",
			messageId: "msg-1",
			turnId: "turn-1",
			author: { kind: "agent", id: "member-1" },
			sequence: 3,
			timestamp: 180,
			event: {
				type: "end",
				toolCallId: "call-stream",
				toolName: "bash",
				isError: false,
				result: { content: [{ type: "text", text: "done" }] },
				startedAt: 100,
				durationMs: 80,
				phases: [],
			},
		});
		expect(ended.message.blocks[0]).toMatchObject({
			type: "tool_call",
			status: "success",
			result: "done",
			streamingOutput: undefined,
		});
	});
});
