import { useRendererMarkdownModel } from "@shared/hooks/useRendererMarkdownModel";
import { MarkdownContent } from "@tengen-agent/theme-ui/markdown/MarkdownContent";
import type { InlineTokenSupport, MarkdownDefinition } from "@tengen-agent/theme-ui/markdown";
import { memo } from "react";
import { useRendererMarkdownScope } from "./RendererMarkdownScope";

export interface RendererMarkdownContentProps {
	readonly text: string;
	readonly cwd?: string | null;
	readonly isStreamingTail?: boolean;
	/** 流式尾块的放出节奏由谁驱动，见 theme-ui `MarkdownContent` 的同名属性。 */
	readonly pacing?: "internal" | "external";
	readonly className?: string;
	readonly inlineTokens?: InlineTokenSupport;
	/** 段内单个换行按原样换行显示，见 theme-ui `MarkdownContent` 的同名属性。 */
	readonly preserveLineBreaks?: boolean;
	readonly definition?: MarkdownDefinition;
}

/** Renderer adapter for the public props-driven markdown view. */
export const RendererMarkdownContent = memo(function RendererMarkdownContent(
	props: RendererMarkdownContentProps,
): JSX.Element {
	const model = useRendererMarkdownScope();
	if (model && props.cwd === undefined) {
		return (
			<MarkdownContent
				{...model}
				text={props.text}
				isStreamingTail={props.isStreamingTail}
				pacing={props.pacing}
				className={props.className}
				inlineTokens={props.inlineTokens}
				preserveLineBreaks={props.preserveLineBreaks}
				definition={props.definition}
			/>
		);
	}
	return <ConnectedMarkdownContent {...props} />;
});

function ConnectedMarkdownContent({
	text,
	cwd: cwdOverride,
	isStreamingTail = false,
	pacing,
	className,
	inlineTokens,
	preserveLineBreaks,
	definition,
}: RendererMarkdownContentProps): JSX.Element {
	const model = useRendererMarkdownModel(cwdOverride);

	return (
		<MarkdownContent
			{...model}
			text={text}
			isStreamingTail={isStreamingTail}
			pacing={pacing}
			className={className}
			inlineTokens={inlineTokens}
			preserveLineBreaks={preserveLineBreaks}
			definition={definition}
		/>
	);
}
