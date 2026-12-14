import { createAssistantMessage } from "@tengen/ai";
import type { ConversationAgentMessageEvent } from "@tengen/runtime-core/conversation";
import { describe, expect, it } from "vitest";
import { reduceConversationMessageEvent } from "./message-stream";

function textEvent(input: {
	readonly conversationId: string;
	readonly messageId: string;
	readonly authorId: string;
	readonly sequence: number;
	readonly delta: string;
}): ConversationAgentMessageEvent {
	const partial = {
		...createAssistantMessage(
			{ api: "message-stream-test", provider: "message-stream-test", model: "fixture" },
			{ timestamp: input.sequence },
		),
		content: [{ type: "text" as const, text: input.delta }],
	};
	return {
		type: "conversation.agent-message-event",
		conversationId: input.conversationId,
		messageId: input.messageId,
		turnId: "request",
		author: { kind: "agent", id: input.authorId },
		sequence: input.sequence,
		timestamp: input.sequence,
		event: { type: "text_delta", contentIndex: 0, delta: input.delta, partial },
	};
}

describe("reduceConversationMessageEvent", () => {
	it("keeps identity, author, role fields, and ordered deltas in one strict Agent message", () => {
		const first = reduceConversationMessageEvent(
			undefined,
			textEvent({
				conversationId: "conversation",
				messageId: "message",
				authorId: "reviewer",
				sequence: 1,
				delta: "a",
			}),
		);
		const second = reduceConversationMessageEvent(
			first,
			textEvent({
				conversationId: "conversation",
				messageId: "message",
				authorId: "reviewer",
				sequence: 2,
				delta: "b",
			}),
		);
		expect(second).toMatchObject({
			conversationId: "conversation",
			sequence: 2,
			message: {
				id: "message",
				turnId: "request",
				authorId: "reviewer",
				kind: "agent",
				role: "assistant",
				phase: "streaming",
				text: "ab",
			},
		});
	});

	it("ignores replayed sequence numbers and rejects cross-message state reuse", () => {
		const firstEvent = textEvent({
			conversationId: "conversation",
			messageId: "message",
			authorId: "reviewer",
			sequence: 1,
			delta: "a",
		});
		const state = reduceConversationMessageEvent(undefined, firstEvent);
		expect(reduceConversationMessageEvent(state, firstEvent)).toBe(state);
		expect(() =>
			reduceConversationMessageEvent(
				state,
				textEvent({
					conversationId: "conversation",
					messageId: "other",
					authorId: "builder",
					sequence: 2,
					delta: "b",
				}),
			),
		).toThrow("does not match");
	});

	it.each([
		["done", "completed"],
		["error", "failed"],
		["aborted", "aborted"],
	] as const)("projects a %s terminal event to the message-owned %s phase", (terminal, phase) => {
		const initial = reduceConversationMessageEvent(
			undefined,
			textEvent({
				conversationId: "conversation",
				messageId: `message-${terminal}`,
				authorId: "reviewer",
				sequence: 1,
				delta: "result",
			}),
		);
		const message = {
			...createAssistantMessage(
				{ api: "message-stream-test", provider: "message-stream-test", model: "fixture" },
				{ timestamp: 1_001, stopReason: terminal === "done" ? "stop" : terminal },
			),
			content: [{ type: "text" as const, text: "result" }],
		};
		const event: ConversationAgentMessageEvent = {
			...textEvent({
				conversationId: "conversation",
				messageId: `message-${terminal}`,
				authorId: "reviewer",
				sequence: 2,
				delta: "",
			}),
			event:
				terminal === "done"
					? { type: "done", reason: "stop", message }
					: { type: "error", reason: terminal, error: message },
		};

		expect(reduceConversationMessageEvent(initial, event).message).toMatchObject({
			phase,
			endedAt: 1_001,
			durationSeconds: 1,
		});
	});

	it("keeps the message running when a model call ends to run tools", () => {
		const initial = reduceConversationMessageEvent(
			undefined,
			textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 1, delta: "x" }),
		);
		const message = {
			...createAssistantMessage(
				{ api: "message-stream-test", provider: "message-stream-test", model: "fixture" },
				{ timestamp: 1_001, stopReason: "toolUse" },
			),
			content: [
				{ type: "text" as const, text: "x" },
				{ type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "a.md" } },
			],
		};
		const event: ConversationAgentMessageEvent = {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 2, delta: "" }),
			event: { type: "done", reason: "toolUse", message },
		};

		const running = reduceConversationMessageEvent(initial, event).message;
		expect(running).toMatchObject({ phase: "streaming", usages: [message.usage] });
		expect(running.endedAt).toBeUndefined();
		expect(running.durationSeconds).toBeUndefined();
		expect(running.blocks).toContainEqual(expect.objectContaining({ type: "tool_call", toolCallId: "call-1" }));
	});

	it("appends post-tool text_end and thinking_end even when earlier text or thinking blocks already exist, without duplicating streamed deltas", () => {
		const call1Narration = reduceConversationMessageEvent(
			undefined,
			textEvent({
				conversationId: "conversation",
				messageId: "message",
				authorId: "a",
				sequence: 1,
				delta: "先查一下",
			}),
		);
		const call1Tool = {
			...createAssistantMessage(
				{ api: "anthropic-messages", provider: "anthropic", model: "claude" },
				{ timestamp: 2, stopReason: "toolUse" },
			),
			content: [
				{ type: "text" as const, text: "先查一下" },
				{ type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "a.md" } },
			],
		};
		const afterTool = reduceConversationMessageEvent(call1Narration, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 2, delta: "" }),
			event: { type: "done", reason: "toolUse", message: call1Tool },
		});

		// Second call delivers thinking_end and text_end without preceding deltas.
		const partialWithThinking = {
			...createAssistantMessage(
				{ api: "anthropic-messages", provider: "anthropic", model: "claude" },
				{ timestamp: 3 },
			),
			content: [{ type: "thinking" as const, thinking: "最终思考" }],
		};
		const afterThinkingEnd = reduceConversationMessageEvent(afterTool, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 3, delta: "" }),
			event: { type: "thinking_end", contentIndex: 0, content: "最终思考", partial: partialWithThinking },
		});
		const partialWithText = {
			...partialWithThinking,
			content: [...partialWithThinking.content, { type: "text" as const, text: "最终正文" }],
		};
		const afterTextEnd = reduceConversationMessageEvent(afterThinkingEnd, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 4, delta: "" }),
			event: { type: "text_end", contentIndex: 1, content: "最终正文", partial: partialWithText },
		});

		expect(afterTextEnd.message.blocks.map((block) => block.type)).toEqual(["text", "tool_call", "thinking", "text"]);
		expect(afterTextEnd.message.blocks[2]).toMatchObject({ type: "thinking", text: "最终思考" });
		expect(afterTextEnd.message.blocks[3]).toMatchObject({ type: "text", text: "最终正文" });
		expect(afterTextEnd.message.text).toBe("先查一下最终正文");

		// A duplicate text_end right after the same text block must not append twice.
		const afterDuplicateTextEnd = reduceConversationMessageEvent(afterTextEnd, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 5, delta: "" }),
			event: { type: "text_end", contentIndex: 1, content: "最终正文", partial: partialWithText },
		});
		expect(afterDuplicateTextEnd.message.text).toBe("先查一下最终正文");
	});

	it("backfills missing trailing text from terminal done after tool calls without duplicating already-streamed text", () => {
		const call1Tool = {
			...createAssistantMessage(
				{ api: "anthropic-messages", provider: "anthropic", model: "claude" },
				{ timestamp: 1, stopReason: "toolUse" },
			),
			content: [
				{ type: "text" as const, text: "准备执行" },
				{ type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "ls" } },
			],
		};
		const afterCall1 = reduceConversationMessageEvent(undefined, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 1, delta: "" }),
			event: { type: "done", reason: "toolUse", message: call1Tool },
		});

		const finalMessage = {
			...createAssistantMessage(
				{ api: "anthropic-messages", provider: "anthropic", model: "claude" },
				{ timestamp: 2, stopReason: "stop" },
			),
			content: [
				{ type: "thinking" as const, thinking: "总结结果" },
				{ type: "text" as const, text: "整段最终答复" },
			],
		};
		const afterDone = reduceConversationMessageEvent(afterCall1, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 2, delta: "" }),
			event: { type: "done", reason: "stop", message: finalMessage },
		});

		expect(afterDone.message.blocks.map((block) => block.type)).toEqual(["text", "tool_call", "thinking", "text"]);
		expect(afterDone.message.blocks[2]).toMatchObject({ type: "thinking", text: "总结结果" });
		expect(afterDone.message.blocks[3]).toMatchObject({ type: "text", text: "整段最终答复" });
		expect(afterDone.message.text).toBe("准备执行整段最终答复");
		expect(afterDone.message.phase).toBe("completed");
	});

	it("appends interleaved thinking and text deltas into their existing blocks without splitting or duplicating on *_end", () => {
		const base = createAssistantMessage(
			{ api: "anthropic-messages", provider: "anthropic", model: "claude" },
			{ timestamp: 1 },
		);
		const s1 = reduceConversationMessageEvent(undefined, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 1, delta: "" }),
			event: {
				type: "thinking_delta",
				contentIndex: 0,
				delta: "先定位问题",
				partial: { ...base, content: [{ type: "thinking", thinking: "先定位问题" }] },
			},
		});
		const s2 = reduceConversationMessageEvent(s1, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 2, delta: "" }),
			event: {
				type: "toolcall_start",
				contentIndex: 1,
				partial: {
					...base,
					content: [
						{ type: "thinking", thinking: "先定位问题" },
						{ type: "toolCall", id: "tc-1", name: "edit", arguments: { path: "a.ts" } },
					],
				},
			},
		});
		const s3 = reduceConversationMessageEvent(s2, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 3, delta: "" }),
			event: {
				type: "thinking_delta",
				contentIndex: 0,
				delta: "，同时编辑文件",
				partial: {
					...base,
					content: [
						{ type: "thinking", thinking: "先定位问题，同时编辑文件" },
						{ type: "toolCall", id: "tc-1", name: "edit", arguments: { path: "a.ts" } },
					],
				},
			},
		});
		const s4 = reduceConversationMessageEvent(s3, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 4, delta: "" }),
			event: {
				type: "text_delta",
				contentIndex: 2,
				delta: "正在修改",
				partial: {
					...base,
					content: [
						{ type: "thinking", thinking: "先定位问题，同时编辑文件" },
						{ type: "toolCall", id: "tc-1", name: "edit", arguments: { path: "a.ts" } },
						{ type: "text", text: "正在修改" },
					],
				},
			},
		});
		const s5 = reduceConversationMessageEvent(s4, {
			...textEvent({ conversationId: "conversation", messageId: "message", authorId: "a", sequence: 5, delta: "" }),
			event: {
				type: "thinking_end",
				contentIndex: 0,
				content: "先定位问题，同时编辑文件",
				partial: {
					...base,
					content: [
						{ type: "thinking", thinking: "先定位问题，同时编辑文件" },
						{ type: "toolCall", id: "tc-1", name: "edit", arguments: { path: "a.ts" } },
						{ type: "text", text: "正在修改" },
					],
				},
			},
		});

		expect(s5.message.blocks.map((block) => block.type)).toEqual(["thinking", "tool_call", "text"]);
		expect(s5.message.blocks[0]).toMatchObject({ type: "thinking", text: "先定位问题，同时编辑文件" });
		expect(s5.message.blocks[2]).toMatchObject({ type: "text", text: "正在修改" });
		expect(s5.message.text).toBe("正在修改");
	});
});
