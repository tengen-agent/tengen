import type { JSX } from "react";

/**
 * 「有会话跑完还没看」的角标：与 `RunningPulseDot` 同位置、同主色，但静止不扩散。
 *
 * 动静区分「还在忙」与「结果已在等你」；未读可能挂很久，常驻动画会让空闲窗口持续重绘。
 */
export function UnreadDot(): JSX.Element {
	return (
		<span
			aria-hidden="true"
			data-unread-dot="true"
			className="pointer-events-none absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-primary"
		/>
	);
}
