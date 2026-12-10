import type { TextBlockViewProps } from "@tengen-agent/theme-ui/chat";

export type RendererMarkdownModel = Pick<
	TextBlockViewProps,
	"host" | "theme" | "labels" | "getFileIconClass" | "onOpenFile" | "onRevealFile" | "onOpenUrl"
>;
