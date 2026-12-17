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
	updateStreamingTail,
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

interface ProcessInputs {
	readonly toolNames: ReadonlySet<string>;
	readonly presentations: ChatAgentMessageViewModel["toolCallPresentations"];
	readonly options: GroupBlocksForWorkOptions;
}

interface CompletedProcess extends ProcessInputs {
	readonly model: ProcessModel;
}

interface StreamingProcess extends ProcessInputs {
	readonly blocks: ChatAgentMessageViewModel["blocks"];
	readonly segments: WorkSegment[];
	readonly summaryBlocks: ChatAgentMessageViewModel["blocks"];
	readonly processSummary: AssistantMessageModel["processSummary"];
	readonly liveDiff: boolean;
}

function matchesProcessInputs(
	cached: ProcessInputs,
	toolNames: ReadonlySet<string>,
	presentations: ChatAgentMessageViewModel["toolCallPresentations"],
	options: GroupBlocksForWorkOptions,
): boolean {
	return (
		cached.toolNames === toolNames &&
		cached.presentations === presentations &&
		cached.options.mode === options.mode &&
		cached.options.showThinking === options.showThinking
	);
}

// 虚拟列表会卸载整行。按块数轮换弱引用缓存，避免历史越长分组副本越多。
const MAX_CACHED_BLOCKS = 8_192;
let completedProcesses = new WeakMap<ChatAgentMessageViewModel["blocks"], CompletedProcess>();
let cachedBlocks = 0;
// 流式数组会不断换引用，每条回复只保留首块对应的最新一次分组。首块仅作查找键，命中仍需校验前缀。
let streamingProcesses = new WeakMap<ChatAgentMessageViewModel["blocks"][number], StreamingProcess>();
let streamingBlocks = 0;

function rememberStreamingProcess(process: StreamingProcess): void {
	const { blocks } = process;
	if (blocks.length < 2 || blocks.length > MAX_CACHED_BLOCKS) return;
	streamingBlocks -= streamingProcesses.get(blocks[0])?.blocks.length ?? 0;
	if (streamingBlocks + blocks.length > MAX_CACHED_BLOCKS) {
		streamingProcesses = new WeakMap();
		streamingBlocks = 0;
	}
	streamingProcesses.set(blocks[0], process);
	streamingBlocks += blocks.length;
}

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
		if (!foldData || isCurrentlyStreaming) return message.blocks;
		// 展开时已有独立的 processSegments，正文不能再对整轮做一遍分组。
		if (expanded) return foldData.answerBlocks;
		return pinApprovedPlanBlocks(foldData.processBlocks, foldData.answerBlocks);
	}, [expanded, exportMode, foldData, isCurrentlyStreaming, message.blocks]);
	const live = useMemo(() => {
		if (!isCurrentlyStreaming || exportMode) return;
		const blocks = message.blocks;
		const presentations = message.toolCallPresentations;
		const previous = streamingProcesses.get(blocks[0]);
		const reused =
			previous && matchesProcessInputs(previous, customToolNames, presentations, groupOptions)
				? updateStreamingTail(previous.blocks, previous.segments, blocks)
				: undefined;
		const segments = reused ?? groupBlocksForWork(blocks, customToolNames, true, standaloneToolCallIds, groupOptions);
		const summaryBlocks = foldData?.processBlocks ?? getLiveProcessBlocks(blocks, customToolNames);
		// 非空思考继续放字不改变思考计数；正文长度却可能改变 todo 收尾特例的折叠边界。
		const processSummary =
			reused &&
			previous &&
			previous.liveDiff === liveToolDiff &&
			(blocks.at(-1)?.type === "thinking" ||
				(previous.summaryBlocks.length === summaryBlocks.length &&
					summaryBlocks.every((block, index) => block === previous.summaryBlocks[index])))
				? previous.processSummary
				: summarizeProcessBlocks(summaryBlocks, {
						showThinking: groupOptions.showThinking,
						liveDiff: liveToolDiff,
					});
		rememberStreamingProcess({
			blocks,
			presentations,
			segments,
			summaryBlocks,
			processSummary,
			toolNames: customToolNames,
			options: groupOptions,
			liveDiff: liveToolDiff,
		});
		return { segments, processSummary };
	}, [
		isCurrentlyStreaming,
		exportMode,
		message.blocks,
		message.toolCallPresentations,
		customToolNames,
		groupOptions,
		standaloneToolCallIds,
		foldData,
		liveToolDiff,
	]);
	const segments = useMemo(
		() =>
			live?.segments ??
			groupBlocksForWork(visibleBlocks, customToolNames, isCurrentlyStreaming, standaloneToolCallIds, groupOptions),
		[live, visibleBlocks, customToolNames, isCurrentlyStreaming, standaloneToolCallIds, groupOptions],
	);
	// 折叠条按「阶段数」计数，而不是原始 block 数——用户看到的单位就是阶段。
	const { processSegments, processSummary, workFoldCount } = useMemo(() => {
		// 流式折叠条展示原始块数，不用另算一次完成态的阶段数。
		if (live) return { processSegments: [], processSummary: live.processSummary, workFoldCount: 0 };
		const blocks = message.blocks;
		const presentations = message.toolCallPresentations;
		const completed = !exportMode && !isCurrentlyStreaming && foldData !== null;
		const cached = completed ? completedProcesses.get(blocks) : undefined;
		if (cached && matchesProcessInputs(cached, customToolNames, presentations, groupOptions)) {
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
		live,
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
		if (exportMode || isCurrentlyStreaming || !foldData || expanded) return segments;
		// 收起时 segments 已含钉住的计划；仍须保留可能正在运行的子代理入口。
		return [...processSegments.filter((segment) => segment.type === "dispatch"), ...segments];
	}, [processSegments, exportMode, isCurrentlyStreaming, foldData, segments, expanded]);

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
