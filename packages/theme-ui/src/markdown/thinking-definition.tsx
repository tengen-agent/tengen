import type { JSX, ReactNode } from "react";
import type { Components } from "react-markdown";
import { extendMarkdown, type MarkdownCodeBlockProps, type MarkdownDefinition } from "./definition";

function ThinkingInlineCode({ children }: { readonly children?: ReactNode }): JSX.Element {
	return <code className="rounded bg-muted/60 px-1 py-px text-[11px] text-muted-foreground">{children}</code>;
}

/** 流式思考卡片里的轻量代码块：跳过 Shiki 高亮与复制栏，避免 3 行视口内频繁重绘。 */
function LiveThinkingCodeBlock({ code }: MarkdownCodeBlockProps): JSX.Element {
	return (
		<pre className="my-1.5 overflow-x-auto rounded-lg border border-border/40 bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] leading-[1.5] text-muted-foreground">
			<code>{code}</code>
		</pre>
	);
}

const thinkingComponents: Components = Object.freeze({
	h1: ({ children }) => (
		<h1 className="mb-1.5 mt-2.5 text-[13px] font-semibold leading-snug text-foreground/80">{children}</h1>
	),
	h2: ({ children }) => (
		<h2 className="mb-1 mt-2 text-[12px] font-semibold leading-snug text-foreground/80">{children}</h2>
	),
	h3: ({ children }) => (
		<h3 className="mb-1 mt-2 text-[12px] font-semibold leading-snug text-foreground/80">{children}</h3>
	),
	h4: ({ children }) => (
		<h4 className="mb-1 mt-1.5 text-[12px] font-medium leading-snug text-foreground/80">{children}</h4>
	),
	p: ({ children }) => <p className="my-1 text-[12px] leading-[1.6]">{children}</p>,
	ul: ({ children }) => <ul className="md-bullet-list my-1 text-[12px] leading-[1.6]">{children}</ul>,
	ol: ({ children }) => (
		<ol className="my-1 ml-4 list-decimal space-y-0.5 text-[12px] leading-[1.6] marker:text-muted-foreground/50">
			{children}
		</ol>
	),
	blockquote: ({ children }) => (
		<blockquote className="my-1.5 border-l border-border/50 pl-2.5 text-[12px] italic text-muted-foreground/80">
			{children}
		</blockquote>
	),
	strong: ({ children }) => <strong className="font-semibold text-foreground/80">{children}</strong>,
	hr: () => <hr className="my-2 border-border/50" />,
});

/**
 * 思考过程专用 Markdown 排版定义：
 * 配合 `data-font-scope="process"` 保持 12px 紧凑层级、用次要文字色与正文回复区分（见 chat/process-typography），
 * 同时完整复用 MarkdownContent 的 GFM、公式、文件/链接徽标与错误边界能力。
 */
export const thinkingMarkdownDefinition: MarkdownDefinition = Object.freeze({
	components: thinkingComponents,
	inlineCode: ThinkingInlineCode,
});

export const liveThinkingMarkdownDefinition: MarkdownDefinition = extendMarkdown(thinkingMarkdownDefinition, {
	codeBlock: LiveThinkingCodeBlock,
});
