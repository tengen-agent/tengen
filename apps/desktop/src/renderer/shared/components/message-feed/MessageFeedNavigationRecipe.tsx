import { MessageTimeline } from "@tengen-agent/theme-ui/chat/MessageTimelineView";
import { ScrollFade, StageDialogContent } from "@tengen-agent/theme-ui/shared";
import { Dialog } from "radix-ui";
import { useEffect, useMemo, useState } from "react";
import { Virtuoso } from "react-virtuoso";
import {
	MessageFeedNavigation,
	useMessageFeedNavigationContext,
} from "./MessageFeedNavigation";
import {
	buildMessageFeedNavigationOutline,
	createMessageFeedNavigationText,
	findActiveMessageFeedNavigationTurnIndex,
	type MessageFeedNavigationLabels,
	type MessageFeedNavigationTurn,
} from "./navigationModel";

export interface MessageFeedNavigationRecipeProps {
	readonly activeItemIndex: number;
	readonly labels: MessageFeedNavigationLabels;
	readonly onNavigate: (itemIndex: number) => void;
	readonly turns: readonly MessageFeedNavigationTurn[];
	/** 仅窗口化消息源提供，按消息标识补充本地目录未持有的匹配正文。 */
	readonly searchEntries?: (query: string) => Promise<ReadonlyMap<string, string> | undefined>;
}

/**
 * Desktop's standard message-outline recipe: a rail of ticks beside the feed, and the full
 * question list on a stage. It is assembled from public behavior and visual primitives, so
 * another feed can replace or reorder any region without adding switches to the primitives.
 */
export function MessageFeedNavigationRecipe(
	props: MessageFeedNavigationRecipeProps,
): JSX.Element {
	return (
		<MessageFeedNavigation.Root>
			<MessageFeedNavigationRecipeContent {...props} />
		</MessageFeedNavigation.Root>
	);
}

function useMatchingPreviews(query: string, search: MessageFeedNavigationRecipeProps["searchEntries"]) {
	const [result, setResult] = useState<{
		query: string;
		search: typeof search;
		previews: ReadonlyMap<string, string>;
	}>();
	useEffect(() => {
		setResult(undefined);
		if (!search || !query) return;
		let cancelled = false;
		const timer = window.setTimeout(async () => {
			const previews = new Map<string, string>();
			try {
				const matches = await search(query);
				if (cancelled) return;
				// 查询只返回命中项，目录状态仅保留短预览，不保留整页消息或全文。
				for (const [id, text] of matches ?? []) {
					previews.set(id, createMessageFeedNavigationText(text).preview);
				}
			} catch (error) {
				if (cancelled) return;
				console.warn(
					"[MessageFeedNavigation] History search failed; using local matches",
					error instanceof Error ? error.name : "unknown",
				);
			}
			setResult({ query, search, previews });
		}, 150);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [query, search]);
	return result?.query === query && result.search === search ? result.previews : undefined;
}

function MessageFeedNavigationRecipeContent({
	activeItemIndex,
	labels,
	onNavigate,
	searchEntries,
	turns,
}: MessageFeedNavigationRecipeProps): JSX.Element {
	const { close, open, query, setOpen } = useMessageFeedNavigationContext("MessageFeedNavigationRecipe");
	const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
	const ticks = useMemo(() => buildMessageFeedNavigationOutline(turns, ""), [turns]);
	const term = open ? createMessageFeedNavigationText(query).searchText : "";
	const matches = useMatchingPreviews(term, searchEntries);
	const searching = Boolean(term && searchEntries && !matches);
	const visibleItems = useMemo(() => {
		if (!term) return ticks;
		if (!matches?.size) return buildMessageFeedNavigationOutline(turns, term);
		// 按当前轮次和全局 itemIndex 生成结果，保留实时消息与尚未写盘的本地匹配。
		const supplemented = turns.map((turn) => {
			if (!turn.entries.some((entry) => matches.has(entry.id))) return turn;
			const entries = turn.entries.map((entry) => {
				const preview = matches.get(entry.id);
				if (preview === undefined || entry.searchText.includes(term)) return entry;
				return { ...entry, preview, searchText: term };
			});
			return { ...turn, entries };
		});
		return buildMessageFeedNavigationOutline(supplemented, term);
	}, [matches, term, ticks, turns]);
	const activeTurnNumber =
		turns[findActiveMessageFeedNavigationTurnIndex(turns, activeItemIndex)]?.turnNumber;
	const activeVisibleIndex = visibleItems.findIndex((item) => item.turnNumber === activeTurnNumber);
	const fallbackPreview = (preview: string): string => preview || labels.emptyRequest;
	// The stage covers the conversation, so a jump closes it to show where it landed.
	const jump = (itemIndex: number): void => {
		onNavigate(itemIndex);
		close();
	};

	return (
		<Dialog.Root open={open} onOpenChange={setOpen}>
			<MessageTimeline.Root>
				<MessageFeedNavigation.State asChild>
					<MessageTimeline.Navigation aria-label={labels.open}>
						<Dialog.Trigger asChild>
							<MessageTimeline.Trigger aria-label={labels.open} title={labels.open} />
						</Dialog.Trigger>
						<MessageTimeline.Rail count={ticks.length}>
							{ticks.map((tick, index) => {
								const preview = fallbackPreview(tick.preview);
								return (
									<MessageTimeline.Tick
										key={tick.id}
										index={index}
										count={ticks.length}
										aria-label={labels.jumpTo(preview)}
										aria-current={tick.turnNumber === activeTurnNumber ? "location" : undefined}
										onClick={() => onNavigate(tick.targetItemIndex)}
									>
										<MessageFeedNavigation.Preview>
											<MessageTimeline.TickPreview aria-hidden>
												{preview}
											</MessageTimeline.TickPreview>
										</MessageFeedNavigation.Preview>
									</MessageTimeline.Tick>
								);
							})}
						</MessageTimeline.Rail>
					</MessageTimeline.Navigation>
				</MessageFeedNavigation.State>
			</MessageTimeline.Root>

			<StageDialogContent
				closeLabel={labels.close}
				artwork={
					<div className="flex h-[min(560px,calc(100vh-112px))] w-[min(520px,calc(100vw-64px))] flex-col gap-4">
						<MessageTimeline.Search>
							<MessageFeedNavigation.Search asChild>
								<MessageTimeline.SearchInput
									type="search"
									placeholder={labels.searchPlaceholder}
									aria-label={labels.searchLabel}
									aria-busy={searching}
									onKeyDown={(event) => {
										const first = visibleItems[0];
										if (event.key !== "Enter" || event.nativeEvent.isComposing || !first) return;
										event.preventDefault();
										jump(first.targetItemIndex);
									}}
								/>
							</MessageFeedNavigation.Search>
						</MessageTimeline.Search>
						{visibleItems.length > 0 ? (
							<ScrollFade
								edges="both"
								fadeSize={32}
								onScrollRef={setScroller}
								className="min-h-0 flex-1 overflow-y-auto px-1.5"
							>
								{scroller ? (
									<Virtuoso
										data={visibleItems}
										customScrollParent={scroller}
										initialTopMostItemIndex={{ index: Math.max(0, activeVisibleIndex), align: "center" }}
										computeItemKey={(_index, item) => item.id}
										itemContent={(_index, item) => (
											<div className="pb-0.5">
												<MessageTimeline.Entry
													aria-current={
														item.turnNumber === activeTurnNumber ? "location" : undefined
													}
													onClick={() => jump(item.targetItemIndex)}
												>
													<MessageTimeline.EntryNumber aria-hidden>
														{item.turnNumber}
													</MessageTimeline.EntryNumber>
													<MessageTimeline.EntryText>
														<MessageTimeline.EntryPreview>
															{fallbackPreview(item.preview)}
														</MessageTimeline.EntryPreview>
														{item.matchPreview ? (
															<MessageTimeline.EntryMatch>
																{item.matchPreview}
															</MessageTimeline.EntryMatch>
														) : null}
													</MessageTimeline.EntryText>
												</MessageTimeline.Entry>
											</div>
										)}
									/>
								) : null}
							</ScrollFade>
						) : (
							<MessageTimeline.Empty>{searching ? null : labels.noResults}</MessageTimeline.Empty>
						)}
					</div>
				}
			>
				<Dialog.Title className="text-[20px] font-semibold text-foreground">{labels.title}</Dialog.Title>
				<Dialog.Description className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
					{labels.description}
				</Dialog.Description>
				<dl className="mt-6 flex flex-col gap-2.5 text-[12px]">
					<div className="flex items-baseline justify-between gap-3">
						<dt className="shrink-0 text-muted-foreground">{labels.totalLabel}</dt>
						<dd className="font-medium tabular-nums text-foreground">{labels.count(turns.length)}</dd>
					</div>
					{activeTurnNumber !== undefined ? (
						<div className="flex items-baseline justify-between gap-3">
							<dt className="shrink-0 text-muted-foreground">{labels.currentLabel}</dt>
							<dd className="font-medium tabular-nums text-foreground">{labels.current(activeTurnNumber)}</dd>
						</div>
					) : null}
				</dl>
			</StageDialogContent>
		</Dialog.Root>
	);
}
