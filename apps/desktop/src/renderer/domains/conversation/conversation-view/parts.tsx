import { Button } from "@shared/components/ui/button";
import { type ConversationParticipantViewModel, conversationItemRenderKey } from "@shared/conversation";
import { PerfMessageScrollProfiler } from "@shared/lib/perf-message-scroll-profiler";
import {
	perfMessageScrollEnabled,
	perfMessageScrollRecordItemSize,
	perfMessageScrollRecordRange,
	perfMessageScrollRecordTotalHeight,
} from "@shared/lib/perf-message-scroll";
import type { ChatConversationItem } from "@shared/store/chat-atoms";
import type { Usage } from "@tengen/ai/protocol";
import { MessageFeed } from "@tengen-agent/theme-ui/chat/MessageFeedView";
import { MessageFeedLayout } from "@tengen-agent/theme-ui/chat/MessageFeedLayoutView";
import { Component, memo, type ReactNode, type RefObject, useCallback, useContext, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ListItem, ListRange, SizeFunction } from "react-virtuoso";
import { ChatContentLayoutContext } from "../components/chat-view/chat-content-width";
import { buildMessageHeightEstimates, createMessageItemSizeRecorder } from "../components/message-list/message-height-estimates";
import { collectAgentUsages } from "../components/message-list/message-list-derived";
import { ModelSwitchBoundary } from "../components/message-list/MessageItem";
import { MessageTimeline } from "../components/message-list/MessageTimeline";
import { historyPlaceholderHeight, requestHistoryRange } from "../services/history-window-view";
import { DefaultAgentMessage, DefaultEventMessage, DefaultUserMessage } from "./defaults";
import { ConversationRowDecorations } from "./extensions";
import { ConversationMessageScope } from "./message-scope";
import { type MessageTemplates, useMessageTemplates } from "./templates";
import { ConversationUsagesContext } from "./usages";
import { useConversationViewport } from "./viewport-frame";

const VIEWPORT_BUFFER = { top: 320, bottom: 80 };

/** Templates for kinds the composition does not declare: read-only content with a copy action. */
const DEFAULT_TEMPLATES: Readonly<Record<ChatConversationItem["kind"], ReactNode>> = {
	user: <DefaultUserMessage />,
	agent: <DefaultAgentMessage />,
	event: <DefaultEventMessage />,
};

/** Spacing and scroll anchor of one row; the last user message keeps room for its actions. */
function MessageRow({
	message,
	isLast,
	children,
}: {
	readonly message: ChatConversationItem;
	readonly isLast: boolean;
	readonly children: ReactNode;
}) {
	return (
		<div
			tabIndex={-1}
			data-entry-id={message.entryId ?? message.id}
			className={isLast && message.kind === "user" ? "pb-9" : "pb-5"}
		>
			{children}
		</div>
	);
}

interface PageAnchorProps {
	readonly messages: readonly ChatConversationItem[];
	readonly scroller: HTMLElement | null;
	readonly visiblePlaceholders: RefObject<readonly number[]>;
	readonly children: ReactNode;
}

type PageAnchor = { row: HTMLElement; top: number };

// 只有补页会将估计高度替换为真实内容。提交前读锚点，等 Virtuoso 自身的尺寸补偿后只纠正剩余偏差。
class HistoryPageAnchor extends Component<PageAnchorProps> {
	private cancel?: () => void;

	getSnapshotBeforeUpdate(previous: PageAnchorProps): PageAnchor | null {
		const { messages, scroller, visiblePlaceholders } = this.props;
		if (!scroller || previous.scroller !== scroller || previous.messages === messages) return null;
		const hydrated = visiblePlaceholders.current.some(
			(index) => messages[index] && historyPlaceholderHeight(messages[index]) === undefined,
		);
		if (!hydrated) return null;
		if (scroller.scrollHeight - scroller.scrollTop <= scroller.clientHeight + 2) return null;
		const viewport = scroller.getBoundingClientRect();
		for (const row of scroller.querySelectorAll<HTMLElement>("[data-item-index]")) {
			if (row.closest("[data-virtuoso-scroller]") !== scroller) continue;
			const bounds = row.getBoundingClientRect();
			if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) continue;
			const index = Number(row.dataset.index);
			if (!messages[index] || messages[index].id !== previous.messages[index]?.id) return null;
			return { row, top: bounds.top - viewport.top };
		}
		return null;
	}

	componentDidUpdate(_previous: PageAnchorProps, _state: unknown, anchor: PageAnchor | null) {
		const { scroller } = this.props;
		if (!anchor || !scroller || this.cancel) return;
		// 首个动画帧可能先于 ResizeObserver；下一帧才能区分列表已补偿的滚动与残余误差。
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				this.cancel?.();
				if (this.props.scroller !== scroller || !scroller.contains(anchor.row)) return;
				const delta = anchor.row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
				if (Math.abs(delta) >= 1) scroller.scrollTop += delta;
			});
		});
		const input = new AbortController();
		this.cancel = () => {
			cancelAnimationFrame(frame);
			input.abort();
			this.cancel = undefined;
		};
		for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) {
			scroller.addEventListener(event, this.cancel, { signal: input.signal, passive: true });
		}
	}

	componentWillUnmount() {
		this.cancel?.();
	}

	render() {
		return this.props.children;
	}
}

interface VirtualizerIdentityState {
	readonly feedKey: string | null;
	readonly itemIdentity: string;
	readonly generation: number;
}

function messageCollectionIdentity(messages: readonly ChatConversationItem[]): string {
	const first = messages.at(0);
	const last = messages.at(-1);
	return `${messages.length}:${first ? conversationItemRenderKey(first) : ""}:${last ? conversationItemRenderKey(last) : ""}`;
}

function useMessageVirtualizerKey(feedKey: string | null, messages: readonly ChatConversationItem[]): number {
	const itemIdentity = messageCollectionIdentity(messages);
	const identityRef = useRef<VirtualizerIdentityState | null>(null);
	const previous = identityRef.current;
	if (previous === null) {
		identityRef.current = { feedKey, itemIdentity, generation: 0 };
		return 0;
	}
	if (previous.feedKey === feedKey) {
		identityRef.current = { ...previous, itemIdentity };
		return previous.generation;
	}
	// A newly created conversation first has no durable path. Resolving that path must not
	// remount the same visible rows; switching between two actual conversations must reset
	// Virtuoso's index-based size tree so measurements cannot leak across conversations.
	const resolvesPendingConversation =
		previous.feedKey === null && feedKey !== null && previous.itemIdentity === itemIdentity;
	const generation = resolvesPendingConversation ? previous.generation : previous.generation + 1;
	identityRef.current = { feedKey, itemIdentity, generation };
	return generation;
}

interface TemplateRowProps {
	readonly template: ReactNode;
	readonly message: ChatConversationItem;
	readonly index: number;
	readonly isTail: boolean;
	readonly isLastUserMessage: boolean;
	readonly participant?: ConversationParticipantViewModel;
}

/** One row rendered from a message template; memoized so only rows whose message changed re-render. */
const TemplateRow = memo(function TemplateRow({ template, ...row }: TemplateRowProps) {
	return <ConversationMessageScope row={row}>{template}</ConversationMessageScope>;
});

/**
 * The virtualized message rows. Declare `<Conversation.UserMessage>`,
 * `<Conversation.AgentMessage>` or `<Conversation.EventMessage>` as children to
 * give a kind its own structure; kinds without a template render read-only.
 */
export function ConversationMessages({ children }: { readonly children?: ReactNode }) {
	const { model, onItemsRendered } = useConversationViewport("Conversation.Messages");
	const templates: MessageTemplates = useMessageTemplates(children);
	const { messages, modelSwitchLabels, scroll, tailMessageId, participantsById, feedKey, deferredContentReady } =
		model;
	const diagnosticsEnabled = perfMessageScrollEnabled();
	const virtualizerKey = useMessageVirtualizerKey(feedKey, messages);
	const measurementWidth = useContext(ChatContentLayoutContext)?.measurementWidth;
	const heightEstimates = useMemo(
		() => buildMessageHeightEstimates(messages, feedKey, measurementWidth),
		[messages, feedKey, measurementWidth],
	);
	const itemSize = useMemo<SizeFunction>(() => {
		const measure = createMessageItemSizeRecorder(messages, feedKey, measurementWidth);
		if (!diagnosticsEnabled) return measure;
		return (element, field) => {
			const measured = measure(element, field);
			if (field !== "offsetHeight") return measured;
			const index = Number.parseInt(element.dataset.index ?? "", 10);
			const estimated = Number.isInteger(index) ? heightEstimates[index] : undefined;
			if (estimated !== undefined) perfMessageScrollRecordItemSize(index, estimated, measured);
			return measured;
		};
	}, [diagnosticsEnabled, heightEstimates, messages, feedKey, measurementWidth]);
	const visiblePlaceholders = useRef<number[]>([]);
	const handleItemsRendered = useCallback(
		(items: ListItem<ChatConversationItem>[]) => {
			onItemsRendered(items);
			const pending = visiblePlaceholders.current;
			pending.length = 0;
			for (const { index } of items) {
				if (messages[index] && historyPlaceholderHeight(messages[index]) !== undefined) pending.push(index);
			}
			// 保留整段历史的逻辑行号。即使窗口被替换且范围不变，也要让新快照有机会补页。
			if (items.length) requestHistoryRange(messages, items[0].index, items[items.length - 1].index);
		},
		[messages, onItemsRendered],
	);
	const handleRangeChanged = useCallback(
		(range: ListRange) => {
			if (diagnosticsEnabled) perfMessageScrollRecordRange(range);
		},
		[diagnosticsEnabled],
	);
	const handleTotalListHeightChange = useCallback(
		(height: number) => {
			scroll.onTotalListHeightChange(height);
			if (diagnosticsEnabled) perfMessageScrollRecordTotalHeight(height);
		},
		[diagnosticsEnabled, scroll.onTotalListHeightChange],
	);
	const lastUserMessageId = useMemo(() => {
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.kind === "user") return message.id;
		}
		return null;
	}, [messages]);
	const sessionUsagesRef = useRef<readonly Usage[]>([]);
	sessionUsagesRef.current = useMemo<readonly Usage[]>(
		() => collectAgentUsages(deferredContentReady ? messages : messages.slice(-4), sessionUsagesRef.current),
		[deferredContentReady, messages],
	);
	const itemContent = useCallback(
		(index: number, message: ChatConversationItem) => {
			const placeholderHeight = historyPlaceholderHeight(message);
			if (placeholderHeight !== undefined) {
				// 预估值已经包含行间距。真实内容到达前，不能为目录摘要提供复制、编辑或批注操作。
				return (
					<div
						aria-hidden="true"
						data-entry-id={message.entryId ?? message.id}
						style={{ height: placeholderHeight }}
						className="pointer-events-none overflow-hidden"
					>
						<div className="mt-2 h-3 w-2/3 rounded-sm bg-muted" />
						<div className="mt-2 h-3 w-1/3 rounded-sm bg-muted" />
					</div>
				);
			}
			const modelSwitchLabel = modelSwitchLabels.get(message.id);
			const participant = message.kind === "agent" ? participantsById.get(message.authorId) : undefined;
			const isTail = message.id === tailMessageId;
			const isLastUserMessage = message.id === lastUserMessageId;
			return (
				<MessageRow message={message} isLast={index === messages.length - 1}>
					{modelSwitchLabel && <ModelSwitchBoundary {...modelSwitchLabel} />}
					<ConversationRowDecorations message={message}>
						<TemplateRow
							template={templates[message.kind] ?? DEFAULT_TEMPLATES[message.kind]}
							message={message}
							index={index}
							isTail={isTail}
							isLastUserMessage={isLastUserMessage}
							{...(participant ? { participant } : {})}
						/>
					</ConversationRowDecorations>
				</MessageRow>
			);
		},
		[lastUserMessageId, messages.length, modelSwitchLabels, tailMessageId, participantsById, templates],
	);

	return (
		<ConversationUsagesContext.Provider value={sessionUsagesRef.current}>
			<HistoryPageAnchor
				messages={messages}
				scroller={scroll.scrollerElement}
				visiblePlaceholders={visiblePlaceholders}
			>
				<MessageFeedLayout.Viewport>
					<PerfMessageScrollProfiler>
						<MessageFeedLayout.Virtualizer asChild>
							<MessageFeed.VirtualList
								key={virtualizerKey}
								virtuosoRef={scroll.virtuosoRef}
								restoreStateFrom={scroll.restoreStateFrom}
								scrollerRef={scroll.scrollerRef}
								items={messages}
								getKey={conversationItemRenderKey}
								atBottomStateChange={scroll.onAtBottomChange}
								totalListHeightChanged={handleTotalListHeightChange}
								followOutput={scroll.followOutput}
								atBottomThreshold={80}
								itemsRendered={handleItemsRendered}
								{...(diagnosticsEnabled ? { rangeChanged: handleRangeChanged } : {})}
								overscan={0}
								increaseViewportBy={VIEWPORT_BUFFER}
								heightEstimates={heightEstimates}
								itemSize={itemSize}
								initialTopMostItemIndex={scroll.initialTopMostItemIndex}
							>
								{(message, index) => itemContent(index, message)}
							</MessageFeed.VirtualList>
						</MessageFeedLayout.Virtualizer>
					</PerfMessageScrollProfiler>
				</MessageFeedLayout.Viewport>
			</HistoryPageAnchor>
		</ConversationUsagesContext.Provider>
	);
}

/** Content after the last message, inside the scrolled list (waiting state, suggestions). */
export function ConversationFooter({ children }: { readonly children?: ReactNode }) {
	return (
		<MessageFeed.Footer>
			<div className="pb-16">{children}</div>
		</MessageFeed.Footer>
	);
}

/**
 * Floating question index on the left edge of the conversation. It needs no
 * message-column width; below 52rem the column fills the area and it hides.
 */
export function ConversationTimelineRail() {
	const { model, activeIndex } = useConversationViewport("Conversation.TimelineRail");
	if (!model.deferredContentReady) return null;
	return (
		<MessageFeedLayout.LeftRail>
			<MessageFeedLayout.RailContent>
				<MessageTimeline
					key={model.feedKey ?? "message-timeline"}
					activeMessageIndex={activeIndex}
					messages={model.messages}
					onNavigate={model.scroll.scrollToMessage}
				/>
			</MessageFeedLayout.RailContent>
		</MessageFeedLayout.LeftRail>
	);
}

/** Shown once the reader is far enough from the newest message. */
export function ConversationScrollToBottom() {
	const { t } = useTranslation("chat");
	const { model } = useConversationViewport("Conversation.ScrollToBottom");
	if (!model.scroll.showScrollToBottom) return null;
	return (
		<Button
			type="button"
			variant="outline"
			size="icon"
			className="absolute bottom-3 left-1/2 z-30 -translate-x-1/2 rounded-full border-border/60 bg-background/90 text-muted-foreground shadow-md backdrop-blur-sm transition-colors hover:bg-accent hover:text-foreground"
			aria-label={t("messageList.scrollToBottom")}
			title={t("messageList.scrollToBottom")}
			onClick={model.scroll.scrollToBottom}
		>
			<span className="icon-[solar--arrow-down-linear] h-3.5 w-3.5" aria-hidden="true" />
		</Button>
	);
}
