import type { TextBlock } from "@shared/conversation";
import type { ChatAgentMessageViewModel } from "@shared/store/atoms";
import { chatDisplayPreferencesAtom, pluginToolCallSlotsAtom } from "@shared/store/atoms";
import { atom, useAtomValue } from "jotai";
import { useMemo } from "react";
import {
	findLastProcessBlockIndex,
	getAssistantFoldData,
	getLiveProcessBlocks,
	groupBlocks,
	isAssistantMessageStreaming,
	selectLiveThinkingId,
	standaloneToolCallIdsOf,
} from "../components/message-list/messageBlockModel";
import { summarizeProcessBlocks } from "../components/message-list/processSummaryModel";
import {
	type GroupBlocksForWorkOptions,
	groupBlocksForWork,
	type WorkSegment,
} from "../components/message-list/progressGroupModel";
import type { AssistantMessageModel } from "../components/message-list/types";
import { pinApprovedPlanBlocks } from "../services/plan-review";

const customToolNamesAtom = atom((get) => new Set(get(pluginToolCallSlotsAtom).map((slot) => slot.toolName)));

interface ProcessModel {
	readonly processSegments: WorkSegment[];
	readonly processSummary: AssistantMessageModel["processSummary"];
	readonly workFoldCount: number;
}

interface CompletedProcess {
	readonly toolNames: ReadonlySet<string>;
	readonly presentations: ChatAgentMessageViewModel["toolCallPresentations"];
	readonly options: GroupBlocksForWorkOptions;
	readonly model: ProcessModel;
}

// 虚拟列表会卸载整行。只弱引用已完成的块快照，按块数轮换，避免历史越长分组副本越多。
const MAX_CACHED_BLOCKS = 8_192;
let completedProcesses = new WeakMap<ChatAgentMessageViewModel["blocks"], CompletedProcess>();
let cachedBlocks = 0;

function rememberProcess(blocks: ChatAgentMessageViewModel["blocks"], process: CompletedProcess): void {
	if (blocks.length > MAX_CACHED_BLOCKS) return;
	if (cachedBlocks + blocks.length > MAX_CACHED_BLOCKS) {
		completedProcesses = new WeakMap();
		cachedBlocks = 0;
	}
	completedProcesses.set(blocks, process);
	cachedBlocks += blocks.length;
}

interface AssistantMessageModelInput {
	expanded: boolean;
	exportMode: boolean;
	isStreaming: boolean;
	isTailMessage: boolean;
	message: ChatAgentMessageViewModel;
	/** The Runtime is predicting the next prompt; shown on the tail reply once it has finished. */
	predicting?: boolean;
	/**
	 * Content that already arrived is still being revealed on screen. The reply keeps its
	 * in-progress presentation (no fold, no footer, live thinking) until the reveal catches up.
	 */
	revealing?: boolean;
	/** A thinking block still being revealed while later tool calls or text are already advancing. */
	revealingThinkingId?: string | null;
}

export function useAssistantMessageModel({
	expanded,
	exportMode,
	isStreaming,
	isTailMessage,
	message,
	predicting = false,
	revealing = false,
	revealingThinkingId = null,
}: AssistantMessageModelInput): AssistantMessageModel {
	const customToolNames = useAtomValue(customToolNamesAtom);
	const displayPreferences = useAtomValue(chatDisplayPreferencesAtom);
	const groupOptions = useMemo(
		() => ({
			mode: displayPreferences.processDisplayMode,
			showThinking: displayPreferences.showThinking,
		}),
		[displayPreferences.processDisplayMode, displayPreferences.showThinking],
	);
	const presentationToolCallIds = useMemo(
		() => new Set(message.toolCallPresentations?.map((presentation) => presentation.toolCallId) ?? []),
		[message.toolCallPresentations],
	);
	// 已批准的计划在列表里是独立卡片、不并入工具组；但不参与折叠分界（见 pinApprovedPlanBlocks）。
	const standaloneToolCallIds = useMemo(
		() => standaloneToolCallIdsOf(message.blocks, presentationToolCallIds),
		[message.blocks, presentationToolCallIds],
	);
	const isReceiving = isAssistantMessageStreaming({ message, isStreaming, isTailMessage });
	const isCurrentlyStreaming = revealing || isReceiving;
	const liveToolDiff = isReceiving && !exportMode;
	const foldData = useMemo(
		() => getAssistantFoldData(message.blocks, customToolNames),
		[message.blocks, customToolNames],
	);
	const visibleBlocks = useMemo(() => {
		// 收起时渲染整个答案区（含插件产物卡片），而不是只留文本。
		if (exportMode && foldData) return foldData.answerBlocks;
		if (!foldData || expanded || isCurrentlyStreaming) return message.blocks;
		return pinApprovedPlanBlocks(foldData.processBlocks, foldData.answerBlocks);
	}, [expanded, exportMode, foldData, isCurrentlyStreaming, message.blocks]);
	const segments = useMemo(
		() =>
			groupBlocksForWork(visibleBlocks, customToolNames, isCurrentlyStreaming, standaloneToolCallIds, groupOptions),
		[visibleBlocks, customToolNames, isCurrentlyStreaming, standaloneToolCallIds, groupOptions],
	);
	// 折叠条按「阶段数」计数，而不是原始 block 数——用户看到的单位就是阶段。
	const { processSegments, processSummary, workFoldCount } = useMemo(() => {
		const blocks = message.blocks;
		const presentations = message.toolCallPresentations;
		const completed = !exportMode && !isCurrentlyStreaming && foldData !== null;
		const cached = completed ? completedProcesses.get(blocks) : undefined;
		if (
			cached?.toolNames === customToolNames &&
			cached.presentations === presentations &&
			cached.options.mode === groupOptions.mode &&
			cached.options.showThinking === groupOptions.showThinking
		) {
			return cached.model;
		}

		const processBlocks =
			foldData?.processBlocks ?? (isCurrentlyStreaming ? getLiveProcessBlocks(blocks, customToolNames) : null);
		const processSummary = processBlocks
			? summarizeProcessBlocks(processBlocks, { showThinking: groupOptions.showThinking, liveDiff: liveToolDiff })
			: null;
		if (!foldData) return { processSegments: [], processSummary, workFoldCount: 0 };

		const group = (ids: ReadonlySet<string>) =>
			groupBlocksForWork(foldData.processBlocks, customToolNames, false, ids, groupOptions);
		const processSegments = completed ? group(standaloneToolCallIds) : [];
		// 批准计划会提升为独立卡片，但计数要沿用提升前的阶段划分。普通回复只分组一次。
		const counted =
			completed && standaloneToolCallIds.size === presentationToolCallIds.size
				? processSegments
				: group(presentationToolCallIds);
		const workFoldCount = counted.filter(
			(segment) => segment.type === "progress_group" || segment.type === "tool_group",
		).length;
		const model = { processSegments, processSummary, workFoldCount };
		if (completed)
			rememberProcess(blocks, { toolNames: customToolNames, presentations, options: groupOptions, model });
		return model;
	}, [
		exportMode,
		isCurrentlyStreaming,
		liveToolDiff,
		foldData,
		message.blocks,
		message.toolCallPresentations,
		customToolNames,
		standaloneToolCallIds,
		presentationToolCallIds,
		groupOptions,
	]);

	const answerSegments = useMemo(() => {
		if (exportMode || isCurrentlyStreaming || !foldData) return segments;
		if (expanded)
			return groupBlocksForWork(foldData.answerBlocks, customToolNames, false, standaloneToolCallIds, groupOptions);
		// 收起时 segments 已含钉住的计划；仍须保留可能正在运行的子代理入口。
		return [...processSegments.filter((segment) => segment.type === "dispatch"), ...segments];
	}, [
		processSegments,
		exportMode,
		isCurrentlyStreaming,
		foldData,
		segments,
		expanded,
		customToolNames,
		standaloneToolCallIds,
		groupOptions,
	]);

	const exportProcessSegments = useMemo(
		() =>
			exportMode && foldData ? groupBlocks(foldData.processBlocks, customToolNames, presentationToolCallIds) : [],
		[customToolNames, exportMode, foldData, presentationToolCallIds],
	);
	const liveThinkingId = useMemo(
		() =>
			displayPreferences.showThinking
				? (selectLiveThinkingId(message.blocks, isCurrentlyStreaming) ??
					(isCurrentlyStreaming ? revealingThinkingId : null))
				: null,
		[displayPreferences.showThinking, message.blocks, isCurrentlyStreaming, revealingThinkingId],
	);
	const streamingTailIndex = useMemo(() => {
		if (!isCurrentlyStreaming) return -1;
		for (let index = segments.length - 1; index >= 0; index--) {
			const segment = segments[index];
			if (segment.type === "single" && segment.block.type === "text" && segment.block.text.length > 0) {
				return index;
			}
		}
		return -1;
	}, [segments, isCurrentlyStreaming]);
	// foldData 上面已经算过一遍，这里复用；deps 也收窄到 blocks/text，
	// 否则 message 引用一变（流式每帧都变）就整段重算。
	const conclusionText = useMemo(() => {
		const blocks = message.blocks;
		if (blocks.length === 0) return (message.text ?? "").trim();
		if (foldData) {
			return foldData.outputBlocks
				.map((block) => block.text.trim())
				.filter(Boolean)
				.join("\n\n");
		}
		if (findLastProcessBlockIndex(blocks, customToolNames) !== -1) return "";
		return blocks
			.filter((block): block is TextBlock => block.type === "text")
			.map((block) => block.text.trim())
			.filter(Boolean)
			.join("\n\n");
	}, [message.blocks, message.text, foldData, customToolNames]);

	return {
		conclusionText,
		exportProcessSegments,
		foldData,
		isCurrentlyStreaming,
		liveToolDiff,
		isPredicting: isTailMessage && !isCurrentlyStreaming && predicting,
		liveThinkingId,
		workFoldCount,
		processSummary,
		segments,
		processSegments,
		answerSegments,
		durationAvailable:
			message.durationSeconds !== undefined &&
			Number.isFinite(message.durationSeconds) &&
			message.durationSeconds >= 0 &&
			!isCurrentlyStreaming,
		streamingTailIndex,
	};
}
