import { type AssistantMessage, createAssistantMessage } from "@tengen/ai";
import type { AssistantSessionEvent, SessionEvent } from "@tengen/runtime-core";
import { describe, expect, it } from "vitest";
import { decodeSessionEvent } from "../../shared/session-event-codec.js";
import { SLIM_ASSISTANT_PARTIAL, slimSessionEventForIpc } from "./slim-session-event-for-ipc.js";

function fatPartial(): AssistantMessage {
	return {
		...createAssistantMessage(
			{ api: "openai-completions", provider: "openai", model: "gpt-test" },
			{ timestamp: 10 },
		),
		content: [{ type: "text", text: "hello ".repeat(2_000) }],
	};
}

function assistantDelta(
	type: "text_delta" | "thinking_delta" | "toolcall_delta",
	partial: AssistantMessage,
): AssistantSessionEvent {
	return {
		schemaVersion: 1,
		sessionId: "session-1",
		eventId: "event-1",
		timestamp: 10,
		source: "agent",
		sequence: 3,
		channel: "assistant",
		turnId: "turn-1",
		modelCallIndex: 0,
		type,
		contentIndex: 0,
		delta: "x",
		partial,
	};
}

describe("slimSessionEventForIpc", () => {
	it("strips growing text and thinking partials while keeping the delta for the renderer", () => {
		const partial = fatPartial();
		const textEvent = assistantDelta("text_delta", partial);
		const slimed = slimSessionEventForIpc(textEvent);

		expect(slimed).not.toBe(textEvent);
		if (textEvent.type !== "text_delta") throw new Error("expected assistant text_delta");
		expect(textEvent.partial).toBe(partial);
		expect(slimed).toMatchObject({ type: "text_delta", delta: "x" });
		if (slimed.channel !== "assistant" || slimed.type !== "text_delta") {
			throw new Error("expected assistant text_delta");
		}
		expect(slimed.partial).toBe(SLIM_ASSISTANT_PARTIAL);
		expect(decodeSessionEvent(slimed)).toBe(slimed);

		const thinking = slimSessionEventForIpc(assistantDelta("thinking_delta", partial));
		if (thinking.channel !== "assistant" || thinking.type !== "thinking_delta") {
			throw new Error("expected assistant thinking_delta");
		}
		expect(thinking.partial).toBe(SLIM_ASSISTANT_PARTIAL);
		expect(decodeSessionEvent(thinking)).toBe(thinking);
	});

	it("keeps only the streaming tool-call block in tool-call partials", () => {
		const toolCall = { type: "toolCall" as const, id: "call-1", name: "write", arguments: { path: "a.ts" } };
		const partial: AssistantMessage = {
			...fatPartial(),
			content: [{ type: "thinking", thinking: "plan ".repeat(2_000) }, { type: "text", text: "hi" }, toolCall],
		};
		const toolEvent = { ...assistantDelta("toolcall_delta", partial), contentIndex: 2 };
		const slimed = slimSessionEventForIpc(toolEvent);
		if (slimed.channel !== "assistant" || slimed.type !== "toolcall_delta") {
			throw new Error("expected assistant toolcall_delta");
		}
		expect(slimed.partial.content[2]).toBe(toolCall);
		expect(slimed.partial.content).toHaveLength(3);
		expect(0 in slimed.partial.content).toBe(false);
		expect(1 in slimed.partial.content).toBe(false);
		expect(partial.content).toHaveLength(3);
		expect(decodeSessionEvent(slimed)).toBe(slimed);
		expect(slimSessionEventForIpc(slimed)).toBe(slimed);
	});

	it("keeps non-assistant events intact", () => {
		const runtimeEvent: SessionEvent = {
			schemaVersion: 1,
			sessionId: "session-1",
			eventId: "event-2",
			timestamp: 11,
			source: "tool",
			type: "tool.phase",
			toolCallId: "call-1",
			toolName: "bash",
			label: "plain",
			atMs: 1,
		};
		expect(slimSessionEventForIpc(runtimeEvent)).toBe(runtimeEvent);
	});

	it("slims tool.update partialResult by stripping details and capping text tail", () => {
		const oversized = `${"a".repeat(20_000)}TAIL_MARKER`;
		const updateEvent: SessionEvent = {
			schemaVersion: 1,
			sessionId: "session-1",
			eventId: "event-3",
			timestamp: 12,
			source: "tool",
			type: "tool.update",
			toolCallId: "call-2",
			toolName: "bash",
			partialResult: {
				content: [{ type: "text", text: oversized }],
				details: { huge: "x".repeat(50_000) },
			},
		};

		const slimed = slimSessionEventForIpc(updateEvent);
		expect(slimed).not.toBe(updateEvent);
		if (slimed.channel === "assistant" || slimed.type !== "tool.update") {
			throw new Error("expected tool.update");
		}
		expect(slimed.partialResult).toEqual({
			content: [{ type: "text", text: expect.stringContaining("TAIL_MARKER") }],
		});
		const text = (slimed.partialResult as { content: Array<{ text: string }> }).content[0]?.text ?? "";
		expect(text.length).toBe(16_384);
		expect(decodeSessionEvent(slimed)).toBe(slimed);
	});

	it("preserves capped details.ansiOutput on tool.update while still stripping other large details", () => {
		const ansiPrefix = "\u001b[32m".repeat(5_000);
		const updateEvent: SessionEvent = {
			schemaVersion: 1,
			sessionId: "session-1",
			eventId: "event-4",
			timestamp: 13,
			source: "tool",
			type: "tool.update",
			toolCallId: "call-3",
			toolName: "bash",
			partialResult: {
				content: [{ type: "text", text: "RUN v3.2.6" }],
				details: {
					ansiOutput: `${ansiPrefix}\u001b[46m RUN \u001b[49m v3.2.6`,
					huge: "x".repeat(50_000),
				},
			},
		};

		const slimed = slimSessionEventForIpc(updateEvent);
		if (slimed.channel === "assistant" || slimed.type !== "tool.update") {
			throw new Error("expected tool.update");
		}
		const partial = slimed.partialResult as {
			content: Array<{ text: string }>;
			details?: Record<string, unknown>;
		};
		expect(partial.content).toEqual([{ type: "text", text: "RUN v3.2.6" }]);
		expect(partial.details).toBeDefined();
		expect("huge" in (partial.details ?? {})).toBe(false);
		const ansiOutput = String(partial.details?.ansiOutput ?? "");
		expect(ansiOutput).toContain("\u001b[46m RUN \u001b[49m v3.2.6");
		expect(ansiOutput.length).toBeLessThanOrEqual(24_576);
		expect(ansiOutput.startsWith("[32m") || ansiOutput.startsWith("32m")).toBe(false);
	});
});
