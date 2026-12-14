import type { ContentBlock, ToolCallBlock } from "@shared/store/atoms";
import type { ExecutionIconKind } from "@tengen-agent/theme-ui/chat/ExecutionIcon";
import { useLayoutEffect, useRef } from "react";
import { getShellExecutionKind, toolIcon } from "../components/blocks/tool-views/shared/parse-tool";
import { PROGRESS_TOOL_NAME } from "../components/message-list/messageBlockModel";

export function toolKind(block: ToolCallBlock): ExecutionIconKind {
	const shell = getShellExecutionKind(block);
	return toolIcon(block.toolName, { isBackground: shell === "background" || shell === "promoted" });
}

export function toolIsActive(block: ToolCallBlock): boolean {
	return block.status === "pending" && (block.startedAt !== undefined || block.argumentStreamIndex !== undefined);
}

interface Activity {
	kind: ExecutionIconKind;
	active: boolean;
	toolCallId?: string;
}

interface ActivityInput {
	scope: string;
	blocks: readonly ContentBlock[];
	thinking: boolean;
	requesting: boolean;
	terminal?: "completed" | "error" | "cancelled";
}

/** 标题可以留着最近一次操作的描述，但只有在真实活动期间才播放动画。 */
function selectActivity(input: ActivityInput, previous?: Activity): Activity {
	if (input.terminal) return { kind: input.terminal, active: false };
	let executing: ToolCallBlock | undefined;
	let generating: ToolCallBlock | undefined;
	let last: ToolCallBlock | undefined;
	for (const block of input.blocks) {
		if (block.type !== "tool_call" || block.toolName === PROGRESS_TOOL_NAME) continue;
		last = block;
		if (!toolIsActive(block)) continue;
		if (block.startedAt === undefined) {
			generating = block;
		} else if (previous?.toolCallId === block.toolCallId) {
			// 并行时，在当前执行结束前不因后续调用启动而反复切换。
			executing = block;
			break;
		} else if (block.startedAt >= (executing?.startedAt ?? 0)) {
			executing = block;
		}
	}
	const tool = executing ?? generating;
	if (tool) return { kind: toolKind(tool), active: true, toolCallId: tool.toolCallId };
	if (input.thinking) return { kind: "thinking", active: true };
	if (input.requesting) return { kind: "model", active: true };
	return { kind: previous?.kind ?? (last ? toolKind(last) : "model"), active: false };
}

export function useExecutionActivity(input: ActivityInput): Activity {
	const previous = useRef<{ scope: string; activity: Activity } | null>(null);
	const last = previous.current?.scope === input.scope ? previous.current.activity : undefined;
	const activity = selectActivity(input, last);
	useLayoutEffect(() => {
		previous.current = { scope: input.scope, activity };
	});
	return activity;
}
