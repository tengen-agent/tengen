import { TurnChangesCard } from "@domains/turn-review/components/TurnChangesCard";
import { useActiveSessionTurnChanges } from "@domains/turn-review/hooks/useSessionTurnReviewState";
import { BotAvatar } from "@shared/components/BotAvatar";
import type { ConversationParticipantViewModel } from "@shared/conversation";
import {
	chatDisplayPreferencesAtom,
	type ChatAgentMessageViewModel,
	type ChatToolCallPresentationViewModel,
} from "@shared/store/atoms";
import type { Usage } from "@tengen/ai/protocol";
import { useThemeSurface } from "@tengen-agent/theme-sdk/appearance";
import { ThemeSurface } from "@tengen-agent/theme-ui/appearance/ThemeSurface";
import { AgentAvatarView } from "@tengen-agent/theme-ui/chat/AgentAvatarView";
import {
	AssistantMessage as AssistantMessagePrimitive,
	type AssistantMessageFoldChip,
	type AssistantMessageFoldMetric,
} from "@tengen-agent/theme-ui/chat/AssistantMessageView";
import { Message } from "@tengen-agent/theme-ui/chat/MessageView";
import { MessageLayout } from "@tengen-agent/theme-ui/chat/MessageLayoutView";
import type { ToolCallDiffStatsProps } from "@tengen-agent/theme-ui/chat/ToolCallBlockView";
import { useAtomValue } from "jotai";
import { createContext, type ReactNode, useCallback, useContext, useId, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { diffStatsViewProps } from "../components/blocks/tool-views/shared/tool-diff-stats";
import { MessageCardsHost } from "../components/MessageCardsHost";
import { CopyButton, formatTime, RelativeTimeLabel } from "../components/message-list/MessageActions";
import { SegmentRenderer } from "../components/message-list/MessageBlockSegments";
import { MessageTokenUsage } from "../components/message-list/MessageTokenUsage";
import { useExpansion } from "../components/message-list/expansionStore";
import { type BlockSegment, isAssistantMessageStreaming, segmentKey } from "../components/message-list/messageBlockModel";
import { buildProcessSummaryView } from "../components/message-list/processSummaryModel";
import { workSegmentKey } from "../components/message-list/progressGroupModel";
import { formatTurnDuration } from "../components/message-list/turnDuration";
import type { AssistantMessageModel } from "../components/message-list/types";
import { WorkSegmentRenderer } from "../components/message-list/WorkSegmentRenderer";
import { useAssistantMessageModel } from "../hooks/useAssistantMessageModel";
import { useExecutionActivity } from "../hooks/useExecutionActivity";
import { useMessageReveal } from "../hooks/useMessageReveal";
import { useConversationFeed } from "./feed";
import { useMessageRow } from "./message-scope";
import { ConversationUsagesContext } from "./usages";

/** What an agent message is rendered from, however its root obtained it. */
export interface AgentMessageInput {
	readonly message: ChatAgentMessageViewModel;
	readonly isTail: boolean;
	/** The conversation has a running Turn. */
	readonly isStreaming: boolean;
	readonly exportMode?: boolean;
	readonly pendingLabel?: string;
	readonly participant?: ConversationParticipantViewModel;
	readonly predicting?: boolean;
	readonly sessionUsages?: readonly Usage[];
	readonly openTeamMember?: (memberId: string) => void;
}

interface FoldSummary {
	readonly metrics: readonly AssistantMessageFoldMetric[];
	readonly summaryParts: readonly string[];
	readonly chips: readonly AssistantMessageFoldChip[];
	readonly hasError: boolean;
	readonly diff: ToolCallDiffStatsProps | undefined;
}

type FoldState = (
	| {
			readonly kind: "streaming";
			readonly count: number;
			readonly startedAt: number | undefined;
			readonly waitingForFirstActivity: boolean;
	  }
	| {
			readonly kind: "complete";
			readonly count: number;
			readonly exportPanelId: string | undefined;
	  }
) & FoldSummary;

interface AgentMessageState {
	readonly input: AgentMessageInput;
	readonly model: AssistantMessageModel;
	readonly expanded: boolean;
	readonly toggleExpanded: () => void;
	readonly exportFoldPanelId: string | undefined;
	readonly labels: AgentMessageLabels;
	readonly isAwaitingFirstActivity: boolean;
	readonly awaitingLabel: string;
	readonly fold: FoldState | null;
	readonly showTokenUsage: boolean;
	readonly hasActions: boolean;
	readonly presentationFor: (segment: BlockSegment) => ChatToolCallPresentationViewModel | undefined;
}

type AgentMessageLabels = ReturnType<typeof useAgentMessageLabels>;

function useAgentMessageLabels() {
	const { t } = useTranslation("chat");
	return useMemo(() => {
		const phrases = t("messageList.streamingPhrases", { returnObjects: true });
		return {
			processing: t("messageList.assistantMessage.processing"),
			waiting: t("messageList.assistantMessage.waiting"),
			preparing: t("messageList.assistantMessage.preparing"),
			predicting: t("messageList.assistantMessage.predicting"),
			streamingFold: (elapsed: number) =>
				t("messageList.assistantFoldTip.streaming", {
					duration: formatTurnDuration(elapsed, t),
				}),
			waitingFold: (elapsed: number) =>
				t("messageList.assistantFoldTip.waiting", {
					duration: formatTurnDuration(elapsed, t),
				}),
			// 被折走的过程里一个阶段都没有（例如只有零散的单次调用）时，不说数量。
			expandFold: (count: number) =>
				count === 0
					? t("messageList.assistantFoldTip.work.expandZero")
					: t("messageList.assistantFoldTip.work.expand", { count }),
			collapseFold: (count: number) =>
				count === 0
					? t("messageList.assistantFoldTip.work.collapseZero")
					: t("messageList.assistantFoldTip.work.collapse", { count }),
			doneFold: t("messageList.assistantFoldTip.done", { defaultValue: "完成" }),
			summaryLabels: {
				toolCount: (count: number) => t("messageList.processSummary.toolCount", { count }),
				shellCount: (count: number) => t("messageList.processSummary.shellCount", { count }),
				codemodeCount: (count: number) => t("messageList.processSummary.codemodeCount", { count }),
				hasThinking: t("messageList.processSummary.hasThinking"),
				errorCount: (count: number) => t("messageList.processSummary.errorCount", { count }),
				skillChip: (name: string) => t("messageList.processSummary.skillChip", { name }),
				mcpChip: (server: string) => t("messageList.processSummary.mcpChip", { server }),
				moreChip: (count: number) => t("messageList.processSummary.moreChip", { count }),
			},
			streamingPhrases: Array.isArray(phrases) ? (phrases as string[]) : [],
		};
	}, [t]);
}

function prefersReducedMotion(): boolean {
	return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * The reply as it should appear on screen now: content that already arrived is revealed
 * at a steady pace, block by block, and the reply keeps its in-progress form until the
 * reveal catches up.
 */
function useRevealedAgentMessageInput(input: AgentMessageInput): {
	input: AgentMessageInput;
	revealing: boolean;
	revealingThinkingId: string | null;
} {
	const displayPreferences = useAtomValue(chatDisplayPreferencesAtom);
	const reveal = useMessageReveal({
		message: input.message,
		streaming: isAssistantMessageStreaming({
			message: input.message,
			isStreaming: input.isStreaming,
			isTailMessage: input.isTail,
		}),
		enabled: displayPreferences.smoothStreaming && !input.exportMode && !prefersReducedMotion(),
		paceThinking: displayPreferences.showThinking,
	});
	const revealedInput = useMemo(
		() => (reveal.message === input.message ? input : { ...input, message: reveal.message }),
		[input, reveal.message],
	);
	return {
		input: revealedInput,
		revealing: reveal.revealing,
		revealingThinkingId: reveal.liveThinkingId ?? null,
	};
}

function useAgentMessageInputState(receivedInput: AgentMessageInput): AgentMessageState {
	const { input, revealing, revealingThinkingId } = useRevealedAgentMessageInput(receivedInput);
	const { message, exportMode = false } = input;
	const { t } = useTranslation("chat");
	const displayPreferences = useAtomValue(chatDisplayPreferencesAtom);
	// 默认「全折叠显示」模式下完成后收起过程；「平铺显示」或「关键工具优先」模式下默认保持展开。
	const defaultFoldExpanded = displayPreferences.processDisplayMode !== "collapsed";
	// 展开态外置：Virtuoso 会卸载滚出视窗的高条目，组件内 state 会被清掉。
	const [expanded, toggleExpanded] = useExpansion(`fold:${message.id}`, defaultFoldExpanded);
	const generatedId = useId();
	const exportFoldPanelId = exportMode ? `export-assistant-fold-${generatedId}` : undefined;
	const model = useAssistantMessageModel({
		expanded,
		exportMode,
		isStreaming: input.isStreaming,
		isTailMessage: input.isTail,
		message,
		predicting: input.predicting ?? false,
		revealing,
		revealingThinkingId,
	});
	const labels = useAgentMessageLabels();
	const toolCallPresentations = useMemo(
		() => new Map(message.toolCallPresentations?.map((presentation) => [presentation.toolCallId, presentation]) ?? []),
		[message.toolCallPresentations],
	);
	const presentationFor = useCallback(
		(segment: BlockSegment): ChatToolCallPresentationViewModel | undefined =>
			segment.type === "single" && segment.block.type === "tool_call"
				? toolCallPresentations.get(segment.block.toolCallId)
				: undefined,
		[toolCallPresentations],
	);
	const hasBlocks = message.blocks.length > 0;
	const isAwaitingFirstActivity = model.isCurrentlyStreaming && !hasBlocks && (message.text?.length ?? 0) === 0;
	const awaitingLabel =
		input.pendingLabel ?? (message.modelRequestStartedAt === undefined ? labels.preparing : labels.waiting);
	const durationLabel = model.durationAvailable ? formatTurnDuration(message.durationSeconds ?? 0, t) : null;
	const summaryView = useMemo(
		() =>
			model.processSummary
				? buildProcessSummaryView(model.processSummary, labels.summaryLabels, durationLabel)
				: null,
		[model.processSummary, labels.summaryLabels, durationLabel],
	);
	const diff = diffStatsViewProps(model.processSummary?.diff, t, "process", !exportMode);
	const showSummary = !model.isCurrentlyStreaming || diff !== undefined || Boolean(model.processSummary?.codemodeCount);
	const foldSummary: FoldSummary = {
		metrics: (showSummary && summaryView?.metrics) || [],
		summaryParts: (showSummary && summaryView?.summaryParts) || [],
		chips: (showSummary && summaryView?.chips) || [],
		hasError: (showSummary && summaryView?.hasError) || false,
		diff,
	};
	const fold: FoldState | null = model.isCurrentlyStreaming
		? {
				...foldSummary,
				kind: "streaming",
				count: message.blocks.length,
				startedAt:
					(isAwaitingFirstActivity ? message.modelRequestStartedAt : undefined) ??
					message.startedAt ??
					message.timestamp,
				waitingForFirstActivity: isAwaitingFirstActivity,
			}
		: model.foldData
			? {
					...foldSummary,
					kind: "complete",
					count: model.workFoldCount,
					exportPanelId: exportFoldPanelId,
				}
			: null;
	const showTokenUsage = !exportMode && Boolean(message.usages?.length);
	return {
		input,
		model,
		expanded,
		toggleExpanded,
		exportFoldPanelId,
		labels,
		isAwaitingFirstActivity,
		awaitingLabel,
		fold,
		showTokenUsage,
		hasActions: model.conclusionText.length > 0 || showTokenUsage,
		presentationFor,
	};
}

const AgentMessageContext = createContext<AgentMessageState | null>(null);

function useAgentMessagePart(part: string): AgentMessageState {
	const state = useContext(AgentMessageContext);
	if (!state) throw new Error(`${part} must be rendered inside <AgentMessage.Root>`);
	return state;
}

/**
 * Renders an agent message from explicit input, outside a conversation feed
 * (export, standalone previews). Inside `<Conversation.AgentMessage>` use
 * `<AgentMessage.Root>`, which takes the same input from the row and the feed.
 */
export function AgentMessageProvider({
	input,
	children,
}: {
	readonly input: AgentMessageInput;
	readonly children: ReactNode;
}) {
	const state = useAgentMessageInputState(input);
	const surface = useThemeSurface("chat.assistantMessage");
	return (
		<AgentMessageContext.Provider value={state}>
			<Message.Root>
				<MessageLayout.Incoming className={surface?.rootClassName} data-theme-surface-root="chat.assistantMessage">
					<ThemeSurface slot="chat.assistantMessage" />
					<MessageLayout.IncomingSurface>{children}</MessageLayout.IncomingSurface>
				</MessageLayout.Incoming>
			</Message.Root>
		</AgentMessageContext.Provider>
	);
}

/** Whether the conversation's Runtime is predicting the next prompt; read only by the tail reply. */
function useFeedPredicting(isTail: boolean): boolean {
	const feed = useConversationFeed("AgentMessage.Root");
	const predicting = useAtomValue(feed.predicting);
	return isTail && predicting;
}

/** An agent reply in the row of the enclosing `<Conversation.AgentMessage>` template. */
function AgentMessageRoot({ children }: { readonly children?: ReactNode }) {
	const row = useMessageRow("AgentMessage.Root");
	const feed = useConversationFeed("AgentMessage.Root");
	const isStreaming = useAtomValue(feed.streaming);
	const predicting = useFeedPredicting(row.isTail);
	const sessionUsages = useContext(ConversationUsagesContext);
	const message = row.message.kind === "agent" ? row.message : null;
	if (!message) return null;
	const awaitingOutput =
		message.phase === "pending" || (message.phase === "streaming" && message.blocks.length === 0 && !message.text);
	return (
		<AgentMessageProvider
			input={{
				message,
				isTail: row.isTail,
				isStreaming,
				predicting,
				sessionUsages,
				...(awaitingOutput && feed.pendingLabel ? { pendingLabel: feed.pendingLabel } : {}),
				...(row.participant ? { participant: row.participant } : {}),
				...(feed.capabilities.openTeamMember ? { openTeamMember: feed.capabilities.openTeamMember } : {}),
			}}
		>
			{children}
		</AgentMessageProvider>
	);
}

/** Avatar, author, time, Turn duration and the running status. */
function AgentMessageHeader() {
	const { t } = useTranslation("chat");
	const { input, model, fold, labels, isAwaitingFirstActivity, awaitingLabel } =
		useAgentMessagePart("AgentMessage.Header");
	const { message, participant } = input;
	// 有过程摘要栏时，总耗时归位到过程摘要栏展示，避免消息头与摘要栏重复。
	const showHeaderDuration = model.durationAvailable && fold?.kind !== "complete";
	return (
		<MessageLayout.Header>
			<MessageLayout.HeaderLeading asChild>
				{participant ? (
					<AgentAvatarView
						name={participant.name}
						avatar={participant.avatar}
						active={model.isCurrentlyStreaming}
						size="lg"
					/>
				) : (
					<BotAvatar active={model.isCurrentlyStreaming} />
				)}
			</MessageLayout.HeaderLeading>
			<Message.Author>{participant?.name ?? "Tengen"}</Message.Author>
			{message.timestamp ? <Message.Meta>{formatTime(message.timestamp)}</Message.Meta> : null}
			{showHeaderDuration ? (
				<>
					<span className="text-[11px] text-muted-foreground/20">·</span>
					<Message.Meta>{formatTurnDuration(message.durationSeconds ?? 0, t)}</Message.Meta>
				</>
			) : null}
			{model.isCurrentlyStreaming ? (
				<Message.Status className="flex">
					<AssistantMessagePrimitive.StreamingStatus
						label={isAwaitingFirstActivity ? awaitingLabel : labels.processing}
					/>
				</Message.Status>
			) : null}
		</MessageLayout.Header>
	);
}

/** The work summary bar: elapsed time while running, then a toggle for the process steps. */
function AgentMessageFold() {
	const { fold, expanded, toggleExpanded, labels, input, model } = useAgentMessagePart("AgentMessage.Fold");
	const { message } = input;
	const preferences = useAtomValue(chatDisplayPreferencesAtom);
	const activity = useExecutionActivity({
		scope: message.id,
		blocks: message.blocks,
		thinking: preferences.showThinking && (message.thinkingActive ?? Boolean(model.liveThinkingId)),
		requesting: message.activeModelCall !== undefined,
		terminal: message.phase === "failed" ? "error" : message.phase === "aborted" ? "cancelled" : fold?.kind === "complete" ? "completed" : undefined,
	});
	if (!fold) return null;
	const streaming = fold.kind === "streaming";
	return (
		<AssistantMessagePrimitive.Fold
			state={fold.kind}
			activity={activity}
			count={fold.count}
			expanded={streaming || expanded}
			startedAt={streaming ? fold.startedAt : undefined}
			waitingForFirstActivity={streaming && fold.waitingForFirstActivity}
			onToggle={toggleExpanded}
			exportPanelId={streaming ? undefined : fold.exportPanelId}
			metrics={fold.metrics}
			summaryParts={fold.summaryParts}
			chips={fold.chips}
			hasError={fold.hasError}
			diff={fold.diff}
			labels={labels}
		/>
	);
}

/** Thinking, tool calls and text of the reply, grouped into work segments. */
function AgentMessageContent() {
	const { input, model, expanded, labels, exportFoldPanelId, isAwaitingFirstActivity, presentationFor } =
		useAgentMessagePart("AgentMessage.Content");
	const { message, exportMode = false } = input;
	const {
		segments,
		processSegments,
		answerSegments,
		exportProcessSegments,
		streamingTailIndex,
		isCurrentlyStreaming,
		liveToolDiff,
		liveThinkingId,
		foldData,
	} = model;
	// 挂载时已经在的段不播入场动画：切回正在运行的会话、滚回视野时它们应当直接在位。
	const mountedSegmentKeysRef = useRef<ReadonlySet<string> | null>(null);
	mountedSegmentKeysRef.current ??= new Set(segments.map((segment) => workSegmentKey(segment)));
	const mountedSegmentKeys = mountedSegmentKeysRef.current;
	const animatesIn = (segment: (typeof segments)[number], isLast: boolean): boolean =>
		isCurrentlyStreaming && isLast && !mountedSegmentKeys.has(workSegmentKey(segment));
	if (message.blocks.length === 0) {
		if (isAwaitingFirstActivity) return null;
		return (
			<div
				className="text-[14px] leading-[1.6] text-foreground"
				style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}
			>
				{message.text || "…"}
			</div>
		);
	}

	const hasFoldedProcess =
		!exportMode && !isCurrentlyStreaming && Boolean(foldData) && (processSegments?.length ?? 0) > 0;

	// 流式期间把过程区与尾段答案区放进与折叠态一致的槽位，避免 isCurrentlyStreaming 从 true 切到 false 时
	// JSX 分支形态变化导致尾段正文 WorkSegmentRenderer / MarkdownContent 被 React 卸载重挂。
	const liveAnswerSplitIndex = (() => {
		if (hasFoldedProcess || exportMode) return 0;
		if (foldData) {
			const answerBlockSet = new Set(foldData.answerBlocks);
			let index = segments.length;
			while (index > 0) {
				const candidate = segments[index - 1];
				const inAnswer =
					candidate.type === "single"
						? answerBlockSet.has(candidate.block)
						: candidate.type === "progress_divider"
							? false
							: candidate.blocks.length > 0 && candidate.blocks.every((block) => answerBlockSet.has(block));
				if (!inAnswer) break;
				index -= 1;
			}
			return index;
		}
		if (isCurrentlyStreaming) {
			const hasProcessSegment = segments.some(
				(segment) =>
					segment.type === "progress_group" ||
					segment.type === "tool_group" ||
					segment.type === "dispatch" ||
					(segment.type === "single" &&
						(segment.block.type === "tool_call" ||
							segment.block.type === "thinking" ||
							segment.block.type === "compaction")),
			);
			if (hasProcessSegment) return segments.length;
		}
		return 0;
	})();

	const liveProcessSegments = !hasFoldedProcess && liveAnswerSplitIndex > 0 ? segments.slice(0, liveAnswerSplitIndex) : null;
	const trailingSegments = hasFoldedProcess
		? (answerSegments ?? segments)
		: liveAnswerSplitIndex > 0
			? segments.slice(liveAnswerSplitIndex)
			: segments;
	const trailingOffset = hasFoldedProcess ? 0 : liveAnswerSplitIndex;

	return (
		<div className="flex flex-col gap-0.5">
			{exportProcessSegments.length > 0 && (
				<div id={exportFoldPanelId} data-export-collapse-panel="" hidden className="flex flex-col gap-0.5">
					{exportProcessSegments.map((segment) => (
						<SegmentRenderer
							key={`export-${segmentKey(segment)}`}
							segment={segment}
							presentation={presentationFor(segment)}
							exportMode
						/>
					))}
				</div>
			)}
			{hasFoldedProcess && expanded ? (
				<AssistantMessagePrimitive.ProcessContainer completedLabel={labels.doneFold}>
					{processSegments?.map((segment) => (
						<WorkSegmentRenderer
							key={workSegmentKey(segment)}
							segment={segment}
							isStreamingTail={false}
							isLiveActivity={false}
							isStreamingMessage={false}
							isProcessSegment
							liveThinkingId={null}
							presentation={presentationFor(segment as BlockSegment)}
							onTeamMemberOpen={input.openTeamMember}
							animateIn={false}
							exportMode={exportMode}
						/>
					))}
				</AssistantMessagePrimitive.ProcessContainer>
			) : null}
			{liveProcessSegments
				? liveProcessSegments.map((segment, index) => (
						<WorkSegmentRenderer
							key={workSegmentKey(segment)}
							segment={segment}
							isStreamingTail={index === streamingTailIndex}
							isLiveActivity={isCurrentlyStreaming && index === segments.length - 1}
							isStreamingMessage={isCurrentlyStreaming}
							modelRequesting={input.message.activeModelCall !== undefined}
							thinkingActive={input.message.thinkingActive}
							liveDiff={liveToolDiff}
							isProcessSegment={isCurrentlyStreaming && index < streamingTailIndex}
							liveThinkingId={liveThinkingId}
							presentation={presentationFor(segment as BlockSegment)}
							onTeamMemberOpen={input.openTeamMember}
							animateIn={animatesIn(segment, index === segments.length - 1)}
							exportMode={exportMode}
						/>
					))
				: null}
			{trailingSegments.map((segment, index) => {
				const segmentIndex = trailingOffset + index;
				const isTailSegment = hasFoldedProcess ? index === streamingTailIndex : segmentIndex === streamingTailIndex;
				const isLastSegment = hasFoldedProcess
					? index === trailingSegments.length - 1
					: segmentIndex === segments.length - 1;
				return (
					<WorkSegmentRenderer
						key={workSegmentKey(segment)}
						segment={segment}
						isStreamingTail={isTailSegment}
						isLiveActivity={isCurrentlyStreaming && isLastSegment}
						isStreamingMessage={isCurrentlyStreaming}
						modelRequesting={input.message.activeModelCall !== undefined}
						thinkingActive={input.message.thinkingActive}
						liveDiff={liveToolDiff}
						isProcessSegment={!hasFoldedProcess && isCurrentlyStreaming && segmentIndex < streamingTailIndex}
						liveThinkingId={liveThinkingId}
						presentation={presentationFor(segment as BlockSegment)}
						onTeamMemberOpen={input.openTeamMember}
						animateIn={animatesIn(segment, isLastSegment)}
						exportMode={exportMode}
					/>
				);
			})}
		</div>
	);
}

/** Rotating phrases under a reply that is producing output. */
function AgentMessageStreamingIndicator() {
	const { model, isAwaitingFirstActivity, labels } = useAgentMessagePart("AgentMessage.StreamingIndicator");
	if (!model.isCurrentlyStreaming || isAwaitingFirstActivity) return null;
	return (
		<div className="mt-2 flex items-center">
			<AssistantMessagePrimitive.StreamingIndicator phrases={labels.streamingPhrases} />
		</div>
	);
}

/** Footer of a finished reply; hidden while it runs and when none of its parts apply. */
function AgentMessageActions({ children }: { readonly children?: ReactNode }) {
	const { model } = useAgentMessagePart("AgentMessage.Actions");
	if (model.isCurrentlyStreaming) return null;
	return (
		<MessageLayout.Footer asChild>
			<div className="gap-2 [&:not(:has(>:not(:empty)))]:hidden">{children}</div>
		</MessageLayout.Footer>
	);
}

/** One row of reply actions (copy, usage, then time); collapses when empty. */
function AgentMessageActionBar({ children }: { readonly children?: ReactNode }) {
	return <div className="flex items-center gap-1 empty:hidden">{children}</div>;
}

/** Copies the reply's conclusion (its final text, without the process steps). */
function AgentMessageCopyAction() {
	const { model } = useAgentMessagePart("AgentMessage.CopyAction");
	if (model.conclusionText.length === 0) return null;
	return <CopyButton getText={() => model.conclusionText} />;
}

/** How long ago the reply ended, next to its other actions. */
function AgentMessageTime() {
	const { input, hasActions } = useAgentMessagePart("AgentMessage.Time");
	const endedAt = input.message.endedAt ?? input.message.timestamp;
	if (!hasActions || !endedAt) return null;
	return <RelativeTimeLabel endedAt={endedAt} />;
}

/** Tokens and cost of the reply, compared with the whole conversation. */
function AgentMessageTokenUsage() {
	const { input, showTokenUsage } = useAgentMessagePart("AgentMessage.TokenUsage");
	if (!showTokenUsage) return null;
	return <MessageTokenUsage usages={input.message.usages ?? []} sessionUsages={input.sessionUsages} />;
}

/** Shown on the newest reply while the Runtime predicts the next prompt. */
function AgentMessagePredictingStatus() {
	const { model, labels } = useAgentMessagePart("AgentMessage.PredictingStatus");
	if (!model.isPredicting) return null;
	return <AssistantMessagePrimitive.PredictingStatus label={labels.predicting} />;
}

/** Per-turn structured file changes card (`edit` / `write`) attached to completed replies. */
function AgentMessageTurnChanges() {
	const { input, model } = useAgentMessagePart("AgentMessage.TurnChanges");
	const { sessionPath, cwd, byMessageId } = useActiveSessionTurnChanges();
	const entry = byMessageId.get(input.message.id);
	const record = input.exportMode ? input.message.turnFileChanges : entry?.record;
	const defaultExpanded = input.exportMode ? true : (entry?.isLatest ?? false);
	const [expanded, toggleExpanded] = useExpansion(
		`turn-changes:${record?.turnId ?? input.message.id}`,
		defaultExpanded,
	);
	if (model.isCurrentlyStreaming || !record || record.files.length === 0) return null;
	return (
		<MessageLayout.AfterBody asChild>
			<div>
				<TurnChangesCard
					record={record}
					sessionPath={sessionPath}
					cwd={cwd}
					expanded={expanded}
					onToggleExpanded={toggleExpanded}
					readOnly={input.exportMode === true}
				/>
			</div>
		</MessageLayout.AfterBody>
	);
}

/** Plugin and subagent cards produced by the reply. */
function AgentMessageCards() {
	const { input } = useAgentMessagePart("AgentMessage.Cards");
	return (
		<MessageLayout.AfterBody asChild>
			<div>
				<MessageCardsHost message={input.message} />
			</div>
		</MessageLayout.AfterBody>
	);
}

/** The standard layout of a reply, for templates that only add to or wrap it. */
export function AgentMessageBody() {
	return (
		<>
			<AgentMessageHeader />
			<AgentMessageFold />
			<div>
				<AgentMessageContent />
			</div>
			<AgentMessageStreamingIndicator />
			<AgentMessageActions>
				<AgentMessageActionBar>
					<AgentMessageCopyAction />
					<AgentMessageTokenUsage />
					<AgentMessageTime />
				</AgentMessageActionBar>
				<AgentMessagePredictingStatus />
			</AgentMessageActions>
			<AgentMessageTurnChanges />
			<AgentMessageCards />
		</>
	);
}

/** Parts for `<Conversation.AgentMessage>` templates (ADR-0147). */
export const AgentMessage = {
	Root: AgentMessageRoot,
	Header: AgentMessageHeader,
	Fold: AgentMessageFold,
	Content: AgentMessageContent,
	StreamingIndicator: AgentMessageStreamingIndicator,
	Actions: AgentMessageActions,
	ActionBar: AgentMessageActionBar,
	CopyAction: AgentMessageCopyAction,
	Time: AgentMessageTime,
	TokenUsage: AgentMessageTokenUsage,
	PredictingStatus: AgentMessagePredictingStatus,
	TurnChanges: AgentMessageTurnChanges,
	Cards: AgentMessageCards,
	Body: AgentMessageBody,
} as const;

/** The reply rendered by the enclosing `<AgentMessage.Root>`, for custom parts. */
export function useAgentMessage(): ChatAgentMessageViewModel {
	return useAgentMessagePart("useAgentMessage").input.message;
}
