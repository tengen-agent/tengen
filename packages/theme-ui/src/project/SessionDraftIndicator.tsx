import type { JSX } from "react";

export interface SessionDraftIndicatorProps {
	/** Localized tooltip and accessible name (e.g. "草稿" / "Draft"). */
	label?: string;
}

/**
 * 侧边栏会话行右侧的草稿小图标。
 *
 * 仅在非当前活跃会话存在未发送草稿时展示；悬停时随行内容一起渐隐，让位给右侧「更多」入口。
 */
export function SessionDraftIndicator({ label }: SessionDraftIndicatorProps): JSX.Element {
	return (
		<span
			data-session-draft="true"
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			title={label}
			className="icon-[solar--pen-2-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground/60"
		/>
	);
}
