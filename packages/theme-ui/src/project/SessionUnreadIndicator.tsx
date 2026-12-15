import type { JSX } from "react";

export interface SessionUnreadIndicatorProps {
	/** Localized tooltip and accessible name (e.g. "有新结果未查看" / "New result not viewed"). */
	label?: string;
}

/**
 * 侧边栏会话行左侧的「跑完未看」主色实心点。
 *
 * 占住与其它行首图标相同的 14px 方格，避免切换状态时标题左右跳动。静态不动画：
 * 「在转」表示还在忙，「停住的点」表示结果已经在等你，两者靠动静一眼区分。
 */
export function SessionUnreadIndicator({ label }: SessionUnreadIndicatorProps): JSX.Element {
	return (
		<span
			data-session-leading-icon="true"
			data-session-unread="true"
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
			title={label}
			className="flex h-3.5 w-3.5 shrink-0 items-center justify-center"
		>
			<span className="h-2 w-2 rounded-full bg-primary" />
		</span>
	);
}
