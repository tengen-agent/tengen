import { connectorTokenValue, parseInputSegments } from "@shared/lib/input-tokens";
import { RendererMarkdownContent } from "@shared/components/RendererMarkdownContent";
import { chatDisplayPreferencesAtom } from "@shared/store/atoms";
import {
	getBuiltinMcpPresetByName,
	resolveMcpPresetIconUrl,
} from "@domains/settings/mcp/builtin-mcp-presets";
import {
	type InlineTokenAnnotation,
	type InlineTokenPiece,
	type InlineTokenSupport,
} from "@tengen-agent/theme-ui/chat";
import { useAtomValue } from "jotai";
import { memo, useMemo } from "react";

interface MarkdownContentProps {
	text: string;
	/** 仅当本 block 是「正在 streaming 消息」的最后一个 text block 时为 true，
	 * 启用新文字淡入。放字节奏由消息层统一驱动（useMessageReveal），这里传入的已是放出后的文本。 */
	isStreamingTail?: boolean;
	className?: string;
	/**
	 * 用户消息传入：把 `@skill:名字` / `@绝对路径` 渲染成行内胶囊。
	 * 图片编号由调用方给（同一条消息里缩略图与胶囊必须同号）；
	 * skill 的别名与图标同理，只有宿主查得到。
	 */
	inlineTokens?: {
		getImageLabel: (path: string) => string;
		getSkill?: (name: string) => { label: string; icon?: string } | undefined;
		annotations: readonly InlineTokenAnnotation[];
		getMember?: (participantId: string) => { label: string; avatar?: string; meta?: string } | undefined;
	};
	/** 用户消息传入：输入框里敲的单个换行按原样显示，不被 Markdown 折成空白。 */
	preserveLineBreaks?: boolean;
}

/** 语法住在 shared/lib/input-tokens，theme-ui 只认结构，因此解析器由宿主注入。 */
function parseTokens(text: string): InlineTokenPiece[] {
	return parseInputSegments(text).segments.flatMap((piece): InlineTokenPiece[] => {
		if (piece.kind === "member") return [{ kind: "text", text: `@${piece.handle}` }];
		if (piece.kind === "connector") return [{ kind: "connector", name: connectorTokenValue(piece.name, piece.tool) }];
		return [piece];
	});
}

/**
 * 连接器的展示名与 logo 来自内置预设表；查不到（自定义服务、已删除的条目）就用服务名兜底。
 * theme-ui 只认一个 name，指定工具时它是 `服务名/工具名`，胶囊显示成「展示名 · 工具名」。
 */
function lookupConnector(value: string): { label: string; iconUrl?: string } {
	const slash = value.indexOf("/");
	const server = slash > 0 ? value.slice(0, slash) : value;
	const tool = slash > 0 ? value.slice(slash + 1) : "";
	const preset = getBuiltinMcpPresetByName(server);
	const iconUrl = preset ? resolveMcpPresetIconUrl(preset) : undefined;
	const label = preset?.name ?? server;
	return { label: tool ? `${label} · ${tool}` : label, ...(iconUrl ? { iconUrl } : {}) };
}

/**
 * Memo'd markdown renderer for reply text. The text arrives already paced by the
 * message-level reveal (useMessageReveal), so the view only fades in appended text.
 */
export const MarkdownContent = memo(function MarkdownContent({
	text,
	isStreamingTail = false,
	className,
	inlineTokens,
	preserveLineBreaks,
}: MarkdownContentProps) {
	const { smoothStreaming } = useAtomValue(chatDisplayPreferencesAtom);
	const effectiveStreamingTail = isStreamingTail && smoothStreaming;
	// 引用要稳定：rehype 插件数组一换，ReactMarkdown 就整树重建。
	const inlineTokenSupport = useMemo<InlineTokenSupport | undefined>(
		() =>
			inlineTokens
				? {
						parse: parseTokens,
						annotations: inlineTokens.annotations,
						getImageLabel: inlineTokens.getImageLabel,
						getConnector: lookupConnector,
						...(inlineTokens.getSkill ? { getSkill: inlineTokens.getSkill } : {}),
						...(inlineTokens.getMember ? { getMember: inlineTokens.getMember } : {}),
					}
				: undefined,
		[inlineTokens],
	);
	return (
		<RendererMarkdownContent
			text={text}
			isStreamingTail={effectiveStreamingTail}
			pacing="external"
			className={className}
			preserveLineBreaks={preserveLineBreaks}
			{...(inlineTokenSupport ? { inlineTokens: inlineTokenSupport } : {})}
		/>
	);
});

export const TextBlockView = MarkdownContent;
