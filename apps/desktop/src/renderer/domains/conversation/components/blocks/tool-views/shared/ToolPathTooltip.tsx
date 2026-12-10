import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@shared/components/ui/tooltip";
import type { JSX, ReactElement } from "react";
import { cloneElement } from "react";

export interface ToolPathTooltipProps {
	/** 悬浮展示的完整绝对路径；未传时直接透传子节点。 */
	readonly path?: string;
	/** 静态 HTML 导出态无法弹出 Portal，退回原生 `title` 属性。 */
	readonly exportMode?: boolean;
	readonly children: ReactElement<{ title?: string }>;
}

/**
 * 工具行文件路径悬浮提示：
 * 使用定制样式的 Radix Tooltip（等宽字体、支持超长路径折行、200ms 延迟）；
 * 导出态回退为原生 `title`。
 */
export function ToolPathTooltip({ path, exportMode = false, children }: ToolPathTooltipProps): JSX.Element {
	if (!path) return children;
	if (exportMode) {
		return cloneElement(children, { title: path });
	}
	return (
		<TooltipProvider delayDuration={200}>
			<Tooltip>
				<TooltipTrigger asChild>{children}</TooltipTrigger>
				<TooltipContent
					side="top"
					align="start"
					sideOffset={6}
					showArrow={false}
					className="pointer-events-none max-w-[460px] break-all rounded-md border border-border/60 bg-popover px-2.5 py-1.5 font-mono text-[11px] leading-[1.45] text-popover-foreground shadow-md"
				>
					{path}
				</TooltipContent>
			</Tooltip>
		</TooltipProvider>
	);
}
