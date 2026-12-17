import type { ChatToolCallPresentationViewModel, ThinkingBlock, ToolCallBlock } from "@shared/store/atoms";
import {
	chatDisplayPreferencesAtom,
	languageAtom,
	pluginAgentToolLabelsAtom,
	pluginI18nByIdAtom,
} from "@shared/store/atoms";
import { ProcessSummaryChips, ProcessSummaryMetrics } from "@tengen-agent/theme-ui/chat/AssistantMessageView";
import { SegmentShell } from "@tengen-agent/theme-ui/chat/MessageBlockSegmentsView";
import { ProgressGroup } from "@tengen-agent/theme-ui/chat/ProgressGroupView";
import { ToolCall, ToolCallDiffStats } from "@tengen-agent/theme-ui/chat/ToolCallBlockView";
import { useAtomValue } from "jotai";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { useExecutionActivity } from "../../hooks/useExecutionActivity";
import { useToolCallLabel, useToolCallTiming } from "../../hooks/useToolCallBlockCapabilities";
import { CompactionBlockView } from "../blocks/CompactionBlock";
import { ErrorBlockView } from "../blocks/ErrorBlock";
import { TextBlockView } from "../blocks/TextBlock";
import { ConciseThinkingBlockView } from "../blocks/ThinkingBlock";
import { ToolActivityIcon } from "../blocks/ToolActivityIcon";
import { EmbeddedToolCallBlockView, ToolCallBlockView } from "../blocks/ToolCallBlock";
import { getToolSkillName, parseMcpTool, toolLabel } from "../blocks/tool-views/shared/parse-tool";
import { ToolPathTooltip } from "../blocks/tool-views/shared/ToolPathTooltip";
import { diffStatsViewProps, getToolCallDiffStats } from "../blocks/tool-views/shared/tool-diff-stats";
import { ContentRenderer } from "./ContentRendering";
import { useExpansion } from "./expansionStore";
import {
	buildProcessSummaryView,
	buildSemanticGroupTitle,
	getProcessSummaryLabels,
	summarizeProcessBlocks,
} from "./processSummaryModel";
import type { GroupBlock, ProgressGroupSegment, WorkSegment } from "./progressGroupModel";
import { isProgressGroupDone } from "./progressGroupModel";
import { SubagentReplyCards } from "./SubagentReplyCards";
import { ToolCallPresentation } from "./ToolCallPresentation";
import { compactWorkActivityText, selectWorkGroupActivity } from "./workActivityModel";

function useToolLabelInputs(): void {
	// toolLabel reads these stores outside React; subscribe here so live titles and rows
	// are recomputed when the language or a plugin-provided label changes.
	useAtomValue(languageAtom);
	useAtomValue(pluginAgentToolLabelsAtom);
	useAtomValue(pluginI18nByIdAtom);
}

interface StageRowProps {
	block: ToolCallBlock;
	exportMode: boolean;
	liveDiff: boolean;
	animateDiff: boolean;
}

const StageRow = memo(function StageRow({ block, exportMode, liveDiff, animateDiff }: StageRowProps) {
	const [expanded, toggle] = useExpansion(`row:${block.toolCallId}`);
	const { t } = useTranslation("chat");
	const label = useToolCallLabel(block, true);
	const mcp = parseMcpTool(block.toolName);
	const skillName = getToolSkillName(block);
	// 技能标签本身就是位置一，不再重复「加载技能」；没有描述和参数时位置二用别名占位。
	const title = skillName ? null : label.name;
	const detail = skillName ? label.detail || label.name : label.detail;
	const diff = diffStatsViewProps(getToolCallDiffStats(block, liveDiff), t, "tool", animateDiff);
	const { badgeLabel: durationLabel } = useToolCallTiming(block, exportMode);

	return (
		<ProgressGroup.RowRoot exportMode={exportMode} expanded={expanded} onToggle={toggle}>
			<ProgressGroup.RowFrame>
				<ProgressGroup.RowTrigger>
					<ToolActivityIcon block={block} exportMode={exportMode} />
					{skillName ? (
						<ToolCall.SkillBadge title={skillName}>
							<span className="truncate">{t("messageList.processSummary.skillChip", { name: skillName })}</span>
						</ToolCall.SkillBadge>
					) : null}
					{mcp ? (
						<ToolCall.Server title={mcp.server}>
							<span className="truncate">{t("messageList.processSummary.mcpChip", { server: mcp.server })}</span>
						</ToolCall.Server>
					) : null}
					{title ? <ProgressGroup.RowLabel>{title}</ProgressGroup.RowLabel> : null}
					{detail ? (
						label.detailTitle ? (
							<ToolPathTooltip path={label.detailTitle} exportMode={exportMode}>
								<ProgressGroup.RowText code={label.detailIsCode}>{detail}</ProgressGroup.RowText>
							</ToolPathTooltip>
						) : (
							<ProgressGroup.RowText title={detail} code={label.detailIsCode}>
								{detail}
							</ProgressGroup.RowText>
						)
					) : null}
					{label.secondary ? (
						label.secondaryTitle ? (
							<ToolPathTooltip path={label.secondaryTitle} exportMode={exportMode}>
								<ProgressGroup.RowSecondary code={label.secondaryIsCode}>
									{label.secondary}
								</ProgressGroup.RowSecondary>
							</ToolPathTooltip>
						) : (
							<ProgressGroup.RowSecondary title={label.secondary} code={label.secondaryIsCode}>
								{label.secondary}
							</ProgressGroup.RowSecondary>
						)
					) : null}
					{diff ? <ToolCallDiffStats {...diff} /> : null}
					<span className="ml-auto flex shrink-0 items-center gap-1.5">
						{durationLabel ? (
							<ProgressGroup.Meta>{durationLabel}</ProgressGroup.Meta>
						) : null}
						<ProgressGroup.RowChevron />
					</span>
				</ProgressGroup.RowTrigger>
				<ProgressGroup.RowContent>
					<ContentRenderer block={block} exportMode={exportMode}>
						<EmbeddedToolCallBlockView block={block} exportMode={exportMode} aliased />
					</ContentRenderer>
				</ProgressGroup.RowContent>
			</ProgressGroup.RowFrame>
		</ProgressGroup.RowRoot>
	);
});

interface StageGroupProps {
	segment: ProgressGroupSegment;
	fallbackTitle: string;
	exportMode: boolean;
	isLiveActivity: boolean;
	isStreamingMessage: boolean;
	liveDiff: boolean;
	liveThinkingId?: string | null;
	modelRequesting?: boolean;
	thinkingActive?: boolean;
}

const StageGroup = memo(function StageGroup({
	segment,
	fallbackTitle,
	exportMode,
	isLiveActivity,
	isStreamingMessage,
	liveDiff,
	liveThinkingId,
	modelRequesting,
	thinkingActive,
}: StageGroupProps) {
	const preferences = useAtomValue(chatDisplayPreferencesAtom);
	const { t } = useTranslation("chat");
	useToolLabelInputs();
	const hasLiveThinking = Boolean(
		liveThinkingId && segment.blocks.some((block) => block.type === "thinking" && block.id === liveThinkingId),
	);
	const done = isProgressGroupDone(segment) && !hasLiveThinking;
	const indicator = useExecutionActivity({
		scope: segment.id,
		blocks: segment.blocks,
		thinking: hasLiveThinking && thinkingActive !== false,
		requesting: isLiveActivity && !segment.closed && Boolean(modelRequesting),
		terminal: done ? "completed" : undefined,
	});

	// 流式执行期间默认展开当前进行中的小组；若开启「已完成小组自动收起」，完成后自动折叠。
	const defaultExpanded =
		!exportMode &&
		isStreamingMessage &&
		(preferences.autoCollapseCompletedGroups ? (isLiveActivity || hasLiveThinking) && !done : true);
	const [expanded, toggle] = useExpansion(`stage:${segment.id}`, defaultExpanded);

	const activity = isLiveActivity && !done
		? selectWorkGroupActivity(segment.blocks, liveThinkingId, indicator.toolCallId)
		: null;
	let liveTitle: string | null = null;
	if (activity?.type === "thinking") {
		liveTitle = t("messageList.progressGroup.thinkingActivity", { text: activity.preview });
	} else if (activity?.type === "tool") {
		const phase = compactWorkActivityText(activity.block.currentPhase ?? "");
		const description = compactWorkActivityText(
			typeof activity.block.args.description === "string" ? activity.block.args.description : "",
		);
		liveTitle = phase || description || toolLabel(activity.block, true).name;
	}

	const summaryStats = summarizeProcessBlocks(segment.blocks, { showThinking: preferences.showThinking, liveDiff });
	const diff = diffStatsViewProps(summaryStats.diff, t, "process", !exportMode);
	const summaryView = buildProcessSummaryView(summaryStats, getProcessSummaryLabels(t));

	return (
		<ProgressGroup.Root
			blockCount={segment.blocks.length}
			done={done}
			exportMode={exportMode}
			expanded={expanded}
			onToggle={toggle}
		>
			<ProgressGroup.Frame>
				<ProgressGroup.Trigger>
					<ProgressGroup.Status activity={indicator} />
					<ProgressGroup.Title>
						{liveTitle ?? segment.summary ?? segment.label ?? fallbackTitle}
					</ProgressGroup.Title>
					{summaryView.metrics.length > 0 ? (
						<ProcessSummaryMetrics metrics={summaryView.metrics} size="compact" className="ml-1" />
					) : null}
					{diff ? <ToolCallDiffStats {...diff} /> : null}
					{summaryView.chips.length > 0 ? <ProcessSummaryChips chips={summaryView.chips} /> : null}
					<ProgressGroup.Chevron />
				</ProgressGroup.Trigger>
				<ProgressGroup.Content>
					{/* thinking 与工具调用按原顺序同列，展开阶段后可见。 */}
					{segment.blocks.map((block) =>
						block.type === "tool_call" ? (
							<StageRow
								key={block.toolCallId}
								block={block}
								exportMode={exportMode}
								liveDiff={liveDiff}
								animateDiff={expanded && !exportMode}
							/>
						) : (
							<ContentRenderer key={block.id} block={block} exportMode={exportMode}>
								{/* 进行中的思考就地带标题展示滚底窗口，不脱离所属阶段组。 */}
								<ConciseThinkingBlockView
									key={`thinking-${block.id}`}
									blockId={block.id}
									text={block.text}
									live={liveThinkingId === block.id}
									thinkingActive={thinkingActive}
									defaultExpanded={!preferences.autoCollapseThinking}
									exportMode={exportMode}
									title={t("messageList.progressGroup.thinkingLabel")}
								/>
							</ContentRenderer>
						),
					)}
				</ProgressGroup.Content>
			</ProgressGroup.Frame>
		</ProgressGroup.Root>
	);
});

interface WorkSegmentRendererProps {
	segment: WorkSegment;
	presentation?: ChatToolCallPresentationViewModel;
	onTeamMemberOpen?: (memberId: string) => void;
	isStreamingTail?: boolean;
	/** This is the last process segment in the currently streaming assistant turn. */
	isLiveActivity?: boolean;
	/** Whether the enclosing assistant message is still streaming. */
	isStreamingMessage?: boolean;
	liveDiff?: boolean;
	/** Whether this segment sits inside the process flow (styles intermediate text as sub-narrative). */
	isProcessSegment?: boolean;
	/** 仍在追加的 thinking block id：就地换成实时滚动卡片。 */
	liveThinkingId?: string | null;
	modelRequesting?: boolean;
	thinkingActive?: boolean;
	animateIn?: boolean;
	exportMode?: boolean;
}

function areBlocksEqual(previous: GroupBlock[], next: GroupBlock[]): boolean {
	return previous.length === next.length && previous.every((block, index) => block === next[index]);
}

function containsThinking(segment: WorkSegment, id: string | null | undefined): boolean {
	if (!id) return false;
	if (segment.type === "single") return segment.block.type === "thinking" && segment.block.id === id;
	return (
		(segment.type === "progress_group" || segment.type === "tool_group") &&
		segment.blocks.some((block) => block.type === "thinking" && block.id === id)
	);
}

function arePropsEqual(previous: WorkSegmentRendererProps, next: WorkSegmentRendererProps): boolean {
	if (
		previous.isStreamingTail !== next.isStreamingTail ||
		previous.isLiveActivity !== next.isLiveActivity ||
		(previous.isLiveActivity && previous.modelRequesting !== next.modelRequesting) ||
		previous.isStreamingMessage !== next.isStreamingMessage ||
		previous.liveDiff !== next.liveDiff ||
		(previous.isProcessSegment !== next.isProcessSegment &&
			previous.segment.type === "single" && previous.segment.block.type === "text") ||
		previous.animateIn !== next.animateIn ||
		previous.exportMode !== next.exportMode ||
		previous.presentation !== next.presentation ||
		previous.onTeamMemberOpen !== next.onTeamMemberOpen
	) {
		return false;
	}
	const a = previous.segment;
	const b = next.segment;
	// 平滑放字中的思考可能不在末段。旧、新归属段都要更新，其余段不跟随全局状态重绘。
	if (
		(previous.liveThinkingId !== next.liveThinkingId || previous.thinkingActive !== next.thinkingActive) &&
		(containsThinking(a, previous.liveThinkingId) || containsThinking(b, next.liveThinkingId))
	) {
		return false;
	}
	if (a === b) return true;
	if (a.type !== b.type) return false;
	if (a.type === "single") return b.type === "single" && a.block === b.block;
	if (a.type === "dispatch") return b.type === "dispatch" && areBlocksEqual(a.blocks, b.blocks);
	if (a.type === "tool_group") return b.type === "tool_group" && areBlocksEqual(a.blocks, b.blocks as GroupBlock[]);
	if (a.type === "progress_divider") return b.type === "progress_divider" && a.block === b.block;
	const other = b as ProgressGroupSegment;
	return (
		a.label === other.label &&
		a.summary === other.summary &&
		a.closed === other.closed &&
		areBlocksEqual(a.blocks, other.blocks)
	);
}

/**
 * Process & answer segment renderer.
 * Supports flat narrative flow, key-tools-first mode, and progress-group collapse mode.
 */
export const WorkSegmentRenderer = memo(function WorkSegmentRenderer({
	segment,
	presentation,
	onTeamMemberOpen,
	isStreamingTail = false,
	isLiveActivity = false,
	isStreamingMessage = false,
	liveDiff = isStreamingMessage,
	isProcessSegment = false,
	liveThinkingId,
	modelRequesting,
	thinkingActive,
	animateIn = false,
	exportMode = false,
}: WorkSegmentRendererProps) {
	const { t } = useTranslation("chat");
	const preferences = useAtomValue(chatDisplayPreferencesAtom);
	let content: JSX.Element | null;

	if (segment.type === "dispatch") {
		content = <SubagentReplyCards blocks={segment.blocks} exportMode={exportMode} />;
	} else if (segment.type === "progress_divider") {
		content = null;
	} else if (segment.type === "progress_group") {
		content = (
			<StageGroup
				segment={segment}
				fallbackTitle={t("messageList.progressGroup.fallbackTitle")}
				exportMode={exportMode}
				isLiveActivity={isLiveActivity}
				modelRequesting={modelRequesting}
				thinkingActive={thinkingActive}
				isStreamingMessage={isStreamingMessage}
				liveDiff={liveDiff && !exportMode}
				liveThinkingId={liveThinkingId}
			/>
		);
	} else if (segment.type === "tool_group") {
		const blocks = segment.blocks as (ToolCallBlock | ThinkingBlock)[];
		const toolBlocks = blocks.filter((block): block is ToolCallBlock => block.type === "tool_call");
		const hasLiveThinking = Boolean(
			liveThinkingId && blocks.some((block) => block.type === "thinking" && block.id === liveThinkingId),
		);
		const done = toolBlocks.every((block) => block.status !== "pending") && !hasLiveThinking;
		const firstThinking = blocks.find((block): block is ThinkingBlock => block.type === "thinking");
		const stats = summarizeProcessBlocks(blocks, { showThinking: preferences.showThinking });
		const semanticTitle =
			toolBlocks.length === 0
				? t(isLiveActivity ? "messageList.progressGroup.thinking" : "messageList.progressGroup.thinkingLabel")
				: done
					? buildSemanticGroupTitle(stats.categories, {
							search: t("messageList.groupActions.search"),
							read: t("messageList.groupActions.read"),
							write: t("messageList.groupActions.write"),
							shell: t("messageList.groupActions.shell"),
							codemode: t("toolLabel.codemode"),
							skill: t("messageList.groupActions.skill"),
							mcp: t("messageList.groupActions.mcp"),
							fallback: t("messageList.progressGroup.genericDone", { count: toolBlocks.length }),
							joinSeparator: t("messageList.groupActions.joinSeparator"),
							andConnector: t("messageList.groupActions.andConnector"),
							etcSuffix: t("messageList.groupActions.etcSuffix"),
						})
					: t("messageList.progressGroup.genericRunning");

		content = (
			<StageGroup
				segment={{
					type: "progress_group",
					id: `heuristic-${toolBlocks[0]?.toolCallId ?? firstThinking?.id ?? "empty"}`,
					stageId: "heuristic",
					closed: done && !isLiveActivity,
					blocks,
				}}
				fallbackTitle={semanticTitle}
				exportMode={exportMode}
				isLiveActivity={isLiveActivity}
				modelRequesting={modelRequesting}
				thinkingActive={thinkingActive}
				isStreamingMessage={isStreamingMessage}
				liveDiff={liveDiff && !exportMode}
				liveThinkingId={liveThinkingId}
			/>
		);
	} else {
		switch (segment.block.type) {
			case "text":
				content = (
					<TextBlockView
						text={segment.block.text}
						isStreamingTail={isStreamingTail}
						className={isProcessSegment ? "text-[13px] leading-[1.6] text-foreground/85" : undefined}
					/>
				);
				break;
			case "thinking":
				content = (
					<ConciseThinkingBlockView
						blockId={segment.block.id}
						text={segment.block.text}
						live={liveThinkingId === segment.block.id}
						thinkingActive={thinkingActive}
						defaultExpanded={!preferences.autoCollapseThinking}
						exportMode={exportMode}
						title={t("messageList.progressGroup.thinkingLabel")}
					/>
				);
				break;
			case "tool_call":
				content = presentation ? (
					<ToolCallPresentation
						block={segment.block}
						presentation={presentation}
						exportMode={exportMode}
						aliased
						onTeamMemberOpen={onTeamMemberOpen}
					/>
				) : (
					<ToolCallBlockView block={segment.block} exportMode={exportMode} liveDiff={liveDiff} aliased />
				);
				break;
			case "error":
				content = <ErrorBlockView block={segment.block} exportMode={exportMode} />;
				break;
			case "compaction":
				content = <CompactionBlockView block={segment.block} exportMode={exportMode} />;
				break;
			default:
				content = null;
		}
	}

	return (
		<SegmentShell animateIn={animateIn}>
			{segment.type === "single" || segment.type === "progress_divider" ? (
				<ContentRenderer block={segment.block} isStreamingTail={isStreamingTail} exportMode={exportMode}>
					{content}
				</ContentRenderer>
			) : (
				content
			)}
		</SegmentShell>
	);
}, arePropsEqual);
