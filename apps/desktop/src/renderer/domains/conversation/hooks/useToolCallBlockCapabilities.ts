import {
	activeSessionAtom,
	backgroundTasksBySessionAtom,
	getBackgroundTasksForSession,
	languageAtom,
	pluginAgentToolLabelsAtom,
	pluginI18nByIdAtom,
	pluginToolCallSlotsAtom,
	type ToolCallBlock,
} from "@shared/store/atoms";
import { useAtomValue } from "jotai";
import { selectAtom } from "jotai/utils";
import { useContext, useId, useMemo } from "react";
import { formatDurationCompact } from "../components/blocks/tool-views/shared/format";
import {
	getShellCommand,
	getShellExecutionKind,
	getStringArg,
	getToolSkillName,
	parseMcpTool,
	type ToolLabelResult,
	toolCallDurationMs,
	toolCallIconColorClass,
	toolIcon,
	toolLabel,
} from "../components/blocks/tool-views/shared/parse-tool";
import { useElapsedWhilePending } from "../components/blocks/tool-views/shared/use-elapsed";
import { useExpansion } from "../components/message-list/expansionStore";
import { ConversationFeedContext } from "../conversation-view/feed";

const activeRuntimeIdAtom = selectAtom(activeSessionAtom, (session) => session?.runtimeId ?? null);
const activeCwdAtom = selectAtom(activeSessionAtom, (session) => session?.cwd ?? null);

export function projectToolCallBlock(block: ToolCallBlock, exportMode = false) {
	const hasResult = block.result !== undefined;
	const hasStreamingOutput = Boolean(block.streamingOutput);
	const hasMeta = block.startedAt !== undefined;
	const shellCommand = getShellCommand(block);
	const shellKind = getShellExecutionKind(block);
	const hasToolSpecificResult =
		(block.toolName === "write" && getStringArg(block.args, "content") !== null) ||
		(block.toolName === "edit" &&
			(block.uiDetails?.diff !== undefined ||
				getStringArg(block.args, "oldText") !== null ||
				getStringArg(block.args, "newText") !== null ||
				Array.isArray(block.args.edits))) ||
		(block.toolName === "ask_user_question" && Array.isArray(block.args.questions)) ||
		(block.toolName === "exit_plan_mode" && getStringArg(block.args, "plan") !== null);
	const mcp = parseMcpTool(block.toolName);
	const imagePreviews = block.imagePreviews ?? (block.imagePreview ? [block.imagePreview] : []);

	return {
		exportMode,
		canExpand: hasResult || hasStreamingOutput || hasMeta || hasToolSpecificResult || shellCommand !== null,
		hasResult,
		hasStreamingOutput,
		hasMeta,
		icon: toolIcon(block.toolName, { isBackground: shellKind === "background" || shellKind === "promoted" }),
		iconColorClass: toolCallIconColorClass(block.status, block.isError, block.uiDetails),
		mcpServer: mcp?.server,
		skillName: getToolSkillName(block),
		isPending: block.status === "pending",
		currentPhase: block.currentPhase,
		shellCommand,
		imagePreviews,
		showImagePreview: imagePreviews.length > 0 && (block.toolName === "read" || mcp !== null),
		audioPreviews: block.audioPreviews ?? [],
		mdIntro: typeof block.args.md_intro === "string" ? block.args.md_intro.trim() : "",
	};
}

export function useToolLabelCwd(): string | null {
	const feed = useContext(ConversationFeedContext);
	const activeCwd = useAtomValue(activeCwdAtom);
	return feed?.workspace.cwd ?? activeCwd;
}

export function useToolCallLabel(block: ToolCallBlock, aliased = false): ToolLabelResult {
	// Work-mode labels depend on the active language, plugin catalogs, and workspace cwd.
	useAtomValue(languageAtom);
	useAtomValue(pluginAgentToolLabelsAtom);
	useAtomValue(pluginI18nByIdAtom);
	const cwd = useToolLabelCwd();
	return toolLabel(block, aliased, cwd);
}

export function useToolCallPluginSlot(toolName: string) {
	const toolCallSlots = useAtomValue(pluginToolCallSlotsAtom);
	return useMemo(() => toolCallSlots.find((slot) => slot.toolName === toolName), [toolCallSlots, toolName]);
}

export function useToolCallBackgroundTask(toolCallId: string, shellCommand: string | null) {
	const activeRuntimeId = useAtomValue(activeRuntimeIdAtom);
	const backgroundTasksMap = useAtomValue(backgroundTasksBySessionAtom);
	return useMemo(() => {
		if (!shellCommand) return undefined;
		const tasks = getBackgroundTasksForSession(backgroundTasksMap, activeRuntimeId);
		return tasks.find((task) => task.toolCallId === toolCallId);
	}, [shellCommand, backgroundTasksMap, activeRuntimeId, toolCallId]);
}

export function useToolCallExpansion(exportMode: boolean, toolCallId: string) {
	const [expanded, onToggle] = useExpansion(`tool:${toolCallId}`);
	const generatedId = useId();
	return {
		expanded,
		panelId: exportMode ? `export-tool-${generatedId}` : undefined,
		onToggle,
	};
}

export function useToolCallTiming(block: ToolCallBlock) {
	const isPending = block.status === "pending";
	const liveElapsedMs = useElapsedWhilePending(block.startedAt, isPending);
	const badgeMs = toolCallDurationMs(block.status, block.durationMs, liveElapsedMs);
	return {
		badgeAvailable: badgeMs !== null,
		badgeLabel: badgeMs !== null ? formatDurationCompact(badgeMs) : null,
	};
}
