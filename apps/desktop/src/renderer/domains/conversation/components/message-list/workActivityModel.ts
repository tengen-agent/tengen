import type { ToolCallBlock } from "@shared/store/atoms";
import { previewTextTail } from "@tengen-agent/theme-ui/chat/text-preview-tail";
import type { GroupBlock } from "./progressGroupModel";

export const WORK_ACTIVITY_PREVIEW_MAX_CHARACTERS = 100;

export type WorkGroupActivity = { type: "tool"; block: ToolCallBlock } | { type: "thinking"; preview: string };

/** Collapse streamed prose into one line while retaining its latest readable content. */
export function compactWorkActivityText(text: string, maxCharacters = WORK_ACTIVITY_PREVIEW_MAX_CHARACTERS): string {
	return previewTextTail(text, maxCharacters);
}

/**
 * Select the activity that best answers “what is the agent doing now?”.
 * A still-running tool wins over later settled calls because tool calls may execute concurrently.
 */
export function selectWorkGroupActivity(
	blocks: readonly GroupBlock[],
	liveThinkingId?: string | null,
	activeToolCallId?: string,
): WorkGroupActivity | null {
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (
			block.type === "tool_call" &&
			block.status === "pending" &&
			(!activeToolCallId || block.toolCallId === activeToolCallId)
		) {
			return { type: "tool", block };
		}
	}

	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (block.type === "tool_call") return { type: "tool", block };
		const preview = previewTextTail(block.text, WORK_ACTIVITY_PREVIEW_MAX_CHARACTERS, {
			streaming: block.id === liveThinkingId,
		});
		if (preview) return { type: "thinking", preview };
	}

	return null;
}
