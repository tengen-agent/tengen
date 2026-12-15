// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import type { VirtuosoHandle } from "react-virtuoso";
import { describe, expect, it, vi } from "vitest";
import { useMessageListScrollModel } from "./useMessageListScrollModel";

describe("useMessageListScrollModel navigation", () => {
	it("keeps the adapter model stable across unrelated rerenders", () => {
		const messages = [createConversationUserMessage({ id: "message-1", text: "hello" })];
		const { result, rerender } = renderHook(
			({ renderPass }) => {
				void renderPass;
				return useMessageListScrollModel({
					isStreaming: false,
					messages,
					sessionId: "session-stable",
				});
			},
			{ initialProps: { renderPass: 0 } },
		);
		const first = result.current;

		rerender({ renderPass: 1 });

		expect(result.current).toBe(first);
	});

	it("keeps the question in view as the answer grows until the reader returns to the bottom", () => {
		const scrollToIndex = vi.fn();
		const question = createConversationUserMessage({ id: "question", text: "Explain" });
		const { result, rerender } = renderHook(
			({ text, isStreaming }) => useMessageListScrollModel({
				isStreaming,
				messages: [question, createConversationAgentMessage({ id: "reply", text, blocks: [] })],
				sessionId: "session-1",
			}),
			{ initialProps: { text: "First paragraph", isStreaming: true } },
		);
		(result.current.virtuosoRef as { current: VirtuosoHandle | null }).current = {
			scrollToIndex,
		} as unknown as VirtuosoHandle;

		act(() => result.current.scrollToMessage(0));
		expect(scrollToIndex).toHaveBeenCalledWith({ index: 0, align: "start", behavior: "smooth" });
		rerender({ text: "More paragraphs", isStreaming: true });
		rerender({ text: "Final answer", isStreaming: false });
		expect(result.current.followOutput).toBe(false);
		act(() => result.current.scrollToBottom());
		expect(scrollToIndex).toHaveBeenLastCalledWith({ index: "LAST", align: "end", behavior: "smooth" });
		expect(result.current.followOutput).toBe("auto");
	});
});
