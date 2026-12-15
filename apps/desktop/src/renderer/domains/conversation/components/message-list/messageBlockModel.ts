import type {
	ChatAgentMessageViewModel,
	ContentBlock,
	TextBlock,
	ThinkingBlock,
	ToolCallBlock,
} from "@shared/store/atoms";
import { isApprovedPlanBlock } from "../../services/plan-review";

/** Work 模式的阶段声明工具（display-only，见 docs/adr/0047）。 */
export const PROGRESS_TOOL_NAME = "progress";

export interface DispatchSegment {
	type: "dispatch";
	blocks: ToolCallBlock[];
}

export function isSubagentDispatchBlock(block: ContentBlock): boolean {
	return (
		block.type === "tool_call" &&
		(block.toolName === "spawn_agent" ||
			block.toolName === "dispatch_workflows" ||
			(block.toolName === "subagent_master" && block.args.action === "dispatch"))
	);
}

/** 在过滤阶段标记和隐藏思考之前合并，避免跨阶段派发被误认为同一批。 */
export function groupDispatches(blocks: ContentBlock[]): (ContentBlock | DispatchSegment)[] {
	if (!blocks.some(isSubagentDispatchBlock)) return blocks;
	const result: (ContentBlock | DispatchSegment)[] = [];
	let current: DispatchSegment | undefined;
	for (const block of blocks) {
		if (block.type === "tool_call" && isSubagentDispatchBlock(block)) {
			if (!current) {
				current = { type: "dispatch", blocks: [] };
				result.push(current);
			}
			current.blocks.push(block);
		} else if (block.type !== "tool_result") {
			if (current && block.type === "text" && !block.text.trim()) continue;
			current = undefined;
			result.push(block);
		}
	}
	return result;
}

export type BlockSegment =
	| DispatchSegment
	| { type: "single"; block: ContentBlock }
	| { type: "tool_group"; blocks: (ToolCallBlock | ThinkingBlock)[] }
	/** Work 模式的 progress 调用，在 coding 渲染下降级为一行轻量小标题分隔符。 */
	| { type: "progress_divider"; block: ToolCallBlock };

export interface AssistantFoldData {
	processBlocks: ContentBlock[];
	trailingBlocks: ContentBlock[];
	/**
	 * 收起时渲染的完整答案区（含插件产物卡片与其后的工具调用），而非只有文本。
	 * 插件自定义 UI 工具是作者主动要给用户看的产物，必须活过大折叠；团队成员卡
	 * 只是执行过程的独立展示形式，不属于答案产物。
	 */
	answerBlocks: ContentBlock[];
	/** 答案区中的文本，供复制按钮与 conclusionText 使用。 */
	outputBlocks: TextBlock[];
	hiddenCount: number;
}

/** Whether a reply is still receiving content, before any on-screen reveal is considered. */
export function isAssistantMessageStreaming({
	message,
	isStreaming,
	isTailMessage,
}: {
	readonly message: Pick<ChatAgentMessageViewModel, "phase">;
	readonly isStreaming: boolean;
	readonly isTailMessage: boolean;
}): boolean {
	return (
		message.phase === "pending" ||
		message.phase === "streaming" ||
		(isTailMessage && isStreaming && message.phase !== "failed" && message.phase !== "aborted")
	);
}

/**
 * 正在追加的 thinking：只有消息末尾那个 thinking block 还会收到 delta。
 * 它在原位改用实时滚动卡片渲染，其余 thinking 仍是折叠条。
 */
export function selectLiveThinkingId(blocks: readonly ContentBlock[], isStreaming: boolean): string | null {
	if (!isStreaming) return null;
	const last = blocks[blocks.length - 1];
	if (!last || last.type !== "thinking" || last.text.length === 0) return null;
	return last.id;
}

function blockKey(block: ContentBlock): string {
	switch (block.type) {
		case "tool_call":
			return `tc-${block.toolCallId}`;
		case "tool_result":
			return `tr-${block.toolCallId}`;
		case "text":
		case "thinking":
		case "error":
		case "compaction":
			return `${block.type}-${block.id}`;
	}
}

export function segmentKey(segment: BlockSegment): string {
	if (segment.type === "single") return blockKey(segment.block);
	if (segment.type === "progress_divider") return `pd-${segment.block.toolCallId}`;
	return `group-${blockKey(segment.blocks[0])}`;
}

/**
 * 在列表里自成一张卡片、不并入工具组的调用：宿主给的展示物，加上已批准的计划。
 * 计划只是分组上独立，折叠分界不变（见 pinApprovedPlanBlocks）。
 */
export function standaloneToolCallIdsOf(
	blocks: readonly ContentBlock[],
	presentationToolCallIds: ReadonlySet<string>,
): Set<string> {
	const ids = new Set(presentationToolCallIds);
	for (const block of blocks) {
		if (block.type === "tool_call" && isApprovedPlanBlock(block)) {
			ids.add(block.toolCallId);
		}
	}
	return ids;
}

function isStandaloneToolUiBlock(
	block: ContentBlock,
	customToolNames: ReadonlySet<string>,
	standaloneToolCallIds: ReadonlySet<string>,
): boolean {
	return (
		block.type === "tool_call" && (customToolNames.has(block.toolName) || standaloneToolCallIds.has(block.toolCallId))
	);
}

function isArtifactToolUiBlock(block: ContentBlock, customToolNames: ReadonlySet<string>): boolean {
	return block.type === "tool_call" && customToolNames.has(block.toolName);
}

export function groupBlocks(
	blocks: ContentBlock[],
	customToolNames: ReadonlySet<string>,
	standaloneToolCallIds: ReadonlySet<string> = new Set(),
): BlockSegment[] {
	const segments: BlockSegment[] = [];
	let batch: (ToolCallBlock | ThinkingBlock)[] = [];
	const flushBatch = (): void => {
		if (batch.length === 0) return;
		segments.push(
			batch.length === 1 ? { type: "single", block: batch[0] } : { type: "tool_group", blocks: [...batch] },
		);
		batch = [];
	};
	for (const block of groupDispatches(blocks)) {
		if (block.type === "dispatch") {
			flushBatch();
			segments.push(block);
		} else if (block.type === "tool_call" && block.toolName === PROGRESS_TOOL_NAME) {
			flushBatch();
			segments.push({ type: "progress_divider", block });
		} else if (isStandaloneToolUiBlock(block, customToolNames, standaloneToolCallIds)) {
			flushBatch();
			segments.push({ type: "single", block });
		} else if (block.type === "tool_call" || block.type === "thinking") {
			batch.push(block);
		} else if (block.type === "tool_result") {
		} else if (block.type === "text" && !block.text.trim() && batch.length > 0) {
		} else {
			flushBatch();
			segments.push({ type: "single", block });
		}
	}
	flushBatch();
	return segments;
}

/** Steps the reply took on the way to its answer; folded away once the reply is done. */
function isProcessBlock(block: ContentBlock): boolean {
	return block.type === "tool_call" || block.type === "thinking" || block.type === "compaction";
}

export function findLastProcessBlockIndex(
	blocks: ContentBlock[],
	customToolNames: ReadonlySet<string> = new Set(),
): number {
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (isArtifactToolUiBlock(block, customToolNames)) continue;
		if (isProcessBlock(block)) return index;
	}
	return -1;
}

const SHORT_EPILOGUE_MAX_CHARS = 80;
const PRIMARY_ANSWER_MIN_CHARS = 160;

function hasStructuredAnswerContent(text: string): boolean {
	return /```|^\s{0,3}#{1,6}\s|^\s*[-*+]\s|^\s*\d+[.)]\s|\|.+\|/m.test(text);
}

function isShortEpilogueText(blocks: TextBlock[]): boolean {
	if (blocks.length !== 1) return false;
	const text = blocks[0].text.trim();
	return text.length > 0 && text.length <= SHORT_EPILOGUE_MAX_CHARS && !hasStructuredAnswerContent(text);
}

function isMaintenanceToolCall(block: ContentBlock): boolean {
	if (block.type !== "tool_call") return false;
	const toolName = block.toolName.toLowerCase();
	if (!toolName.includes("todo")) return false;
	return block.args.action === "update";
}

function findPreviousPrimaryAnswerIndex(blocks: ContentBlock[], beforeIndex: number): number {
	for (let index = beforeIndex - 1; index >= 0; index--) {
		const block = blocks[index];
		if (isProcessBlock(block)) return -1;
		if (block.type !== "text") continue;
		if (block.text.trim().length >= PRIMARY_ANSWER_MIN_CHARS) return index;
	}
	return -1;
}

function findProcessBoundary(blocks: ContentBlock[], customToolNames: ReadonlySet<string>) {
	const lastProcessIndex = findLastProcessBlockIndex(blocks, customToolNames);
	if (lastProcessIndex === -1) return null;

	// 插件产物和引出产物的文字属于答案区，过程汇总也使用同一条分界（见 ADR-0047）。
	const firstArtifactIndex = blocks.findIndex((block) => isArtifactToolUiBlock(block, customToolNames));
	const answerStart =
		firstArtifactIndex === -1
			? lastProcessIndex + 1
			: findLastProcessBlockIndex(blocks.slice(0, firstArtifactIndex), customToolNames) + 1;
	return { lastProcessIndex, answerStart, hasArtifact: firstArtifactIndex !== -1 };
}

export function getLiveProcessBlocks(blocks: ContentBlock[], customToolNames: ReadonlySet<string>): ContentBlock[] {
	const boundary = findProcessBoundary(blocks, customToolNames);
	return boundary ? blocks.slice(0, boundary.answerStart) : [];
}

export function getAssistantFoldData(
	blocks: ContentBlock[],
	customToolNames: ReadonlySet<string>,
): AssistantFoldData | null {
	const boundary = findProcessBoundary(blocks, customToolNames);
	if (!boundary) return null;
	const { lastProcessIndex, answerStart } = boundary;
	const answerBlocks = blocks.slice(answerStart);
	const trailingTextBlocks = answerBlocks.filter(
		(block): block is TextBlock => block.type === "text" && block.text.trim().length > 0,
	);
	const { hasArtifact } = boundary;
	// 光有产物、没有收尾文字也算有答案，照样值得折叠出来。
	if (trailingTextBlocks.length === 0 && !hasArtifact) return null;

	const lastProcessBlock = blocks[lastProcessIndex];
	// 「todo 收尾 + 一句短跋」的老特例只在没有产物时适用；有产物时分界已由产物决定。
	const primaryAnswerIndex =
		!hasArtifact && isMaintenanceToolCall(lastProcessBlock) && isShortEpilogueText(trailingTextBlocks)
			? findPreviousPrimaryAnswerIndex(blocks, lastProcessIndex)
			: -1;
	if (primaryAnswerIndex !== -1) {
		const primaryAnswerBlock = blocks[primaryAnswerIndex] as TextBlock;
		const outputBlocks = [primaryAnswerBlock, ...trailingTextBlocks];
		const outputBlockSet = new Set<ContentBlock>(outputBlocks);
		const trailingBlocks = blocks.filter((block) => outputBlockSet.has(block));
		return {
			processBlocks: blocks.filter((block) => !outputBlockSet.has(block)),
			trailingBlocks,
			answerBlocks: trailingBlocks,
			outputBlocks,
			hiddenCount: blocks.length - outputBlocks.length,
		};
	}

	// 没有任何东西被折走时不显示折叠条（产物出现在首个工具调用之前时会发生）。
	if (answerStart === 0) return null;

	return {
		processBlocks: blocks.slice(0, answerStart),
		trailingBlocks: answerBlocks,
		answerBlocks,
		outputBlocks: trailingTextBlocks,
		hiddenCount: answerStart,
	};
}
