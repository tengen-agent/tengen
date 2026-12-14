import { RendererMarkdownContent } from "@shared/components/RendererMarkdownContent";
import { ThinkingBlock } from "@tengen-agent/theme-ui/chat/ThinkingBlockView";
import { liveThinkingMarkdownDefinition, thinkingMarkdownDefinition } from "@tengen-agent/theme-ui/markdown";
import { memo, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useExpansion } from "../message-list/expansionStore";

/** 思考进行中的滚动窗口可见行数。 */
const LIVE_VISIBLE_LINES = 6;
/** 稍长于 CollapsePanel 的收起过渡（200ms），等滚底窗口收完再换成完整正文。 */
const LIVE_COLLAPSE_MS = 220;

interface ThinkingBlockProps {
	/** 稳定的 block id：展开态按它外置存储，跨流式结束与列表重挂保持。 */
	readonly blockId: string;
	readonly text: string;
	/** 思考仍在追加：标题栏照常显示，正文换成滚底窗口，默认展开。 */
	readonly live?: boolean;
	/** 放字可能晚于模型结束；图标只跟随实际思考。 */
	readonly thinkingActive?: boolean;
	/** 思考结束后的默认展开态；用户点过之后以用户的选择为准。 */
	readonly defaultExpanded?: boolean;
	readonly exportMode?: boolean;
	readonly title?: string;
}

/** 思考正文按紧凑弱化 Markdown 渲染；流式态跳过 Shiki 与延迟放出，避免滚动视口测高滞后。 */
export const ThinkingMarkdown = memo(function ThinkingMarkdown({
	text,
	live = false,
}: {
	readonly text: string;
	readonly live?: boolean;
}): JSX.Element {
	return (
		<RendererMarkdownContent
			text={text}
			isStreamingTail={false}
			definition={live ? liveThinkingMarkdownDefinition : thinkingMarkdownDefinition}
		/>
	);
});

/**
 * 思考结束且要收起时，滚底窗口先在原位播完收起过渡，再换成完整正文的折叠面板；
 * 直接切换会让窗口瞬间消失。结束后保持展开时立即换成完整正文。
 */
function useLiveWindowShown(live: boolean, expanded: boolean): boolean {
	const [lingering, setLingering] = useState(live);
	useEffect(() => {
		if (live) {
			setLingering(true);
			return;
		}
		if (!lingering) return;
		if (expanded) {
			setLingering(false);
			return;
		}
		const timer = window.setTimeout(() => setLingering(false), LIVE_COLLAPSE_MS);
		return () => window.clearTimeout(timer);
	}, [live, expanded, lingering]);
	return live || (lingering && !expanded);
}

/**
 * 思考块：进行中与结束后是同一个组件，标题栏（图标 + 标题 + 箭头）始终在，
 * 思考结束时只换正文、不卸载重挂。展开态的默认值随 `live` 变化：进行中展开，
 * 结束后按 `defaultExpanded`；用户手动切过就一直按用户的来。
 */
function ThinkingBlockRecipe({
	blockId,
	text,
	live = false,
	thinkingActive = live,
	defaultExpanded = false,
	exportMode = false,
	title,
	showLineCount,
}: ThinkingBlockProps & { readonly showLineCount: boolean }): JSX.Element {
	const { t } = useTranslation("chat");
	const resolvedTitle = title ?? t("thinkingBlock.title");
	const [expanded, toggle] = useExpansion(`thinking:${blockId}`, live || defaultExpanded);
	const liveWindowShown = useLiveWindowShown(live, expanded);
	const excerptId = useId();
	// 收起时标题栏带一行思考摘要；展开时正文就在下方，不重复。
	const showExcerpt = !expanded && !exportMode && text.trim().length > 0;
	return (
		<ThinkingBlock.Root expanded={expanded} onExpandedChange={toggle} exportMode={exportMode}>
			<ThinkingBlock.Frame>
				<ThinkingBlock.Trigger
					data-export-label-collapsed={resolvedTitle}
					data-export-label-expanded={resolvedTitle}
					aria-describedby={showExcerpt ? excerptId : undefined}
				>
					<ThinkingBlock.Icon active={live && thinkingActive && !exportMode} />
					<ThinkingBlock.Title>{resolvedTitle}</ThinkingBlock.Title>
					{showExcerpt ? <ThinkingBlock.Excerpt id={excerptId} text={text} live={live} /> : null}
					{showLineCount && !live ? (
						<ThinkingBlock.LineCount>
							{t("thinkingBlock.lineCount", { count: text.split("\n").length })}
						</ThinkingBlock.LineCount>
					) : null}
					<ThinkingBlock.Chevron />
				</ThinkingBlock.Trigger>
				{liveWindowShown ? (
					<ThinkingBlock.LiveContent text={text} visibleLines={LIVE_VISIBLE_LINES}>
						<ThinkingMarkdown text={text} live />
					</ThinkingBlock.LiveContent>
				) : (
					<ThinkingBlock.Content>
						<ThinkingMarkdown text={text} />
					</ThinkingBlock.Content>
				)}
			</ThinkingBlock.Frame>
		</ThinkingBlock.Root>
	);
}

export function ThinkingBlockView(props: ThinkingBlockProps): JSX.Element {
	return <ThinkingBlockRecipe {...props} showLineCount />;
}

/** Work narration keeps the same behavior and layout but omits the technical line count. */
export function ConciseThinkingBlockView(props: ThinkingBlockProps): JSX.Element {
	return <ThinkingBlockRecipe {...props} showLineCount={false} />;
}
