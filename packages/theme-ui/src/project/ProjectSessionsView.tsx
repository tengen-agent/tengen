import { cn } from "@tengen-agent/ui/utils";
import { useRef, type JSX, type ReactNode } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import type { SessionListCommand, SessionListMoreCommand } from "./types";
import { useActiveSessionAutoScroll } from "./useActiveSessionAutoScroll";
import type { VerticalDragContainerProps } from "./useVerticalDragSort";

export interface ProjectSessionsViewItem {
	active?: boolean;
	key: string;
}

export interface ProjectSessionsViewProps<T extends ProjectSessionsViewItem> {
	/** 已比默认条数多显示了会话时可收起；缺省表示处于收起态。 */
	collapse?: SessionListCommand;
	empty: ReactNode;
	expanded: boolean;
	listDragProps?: VerticalDragContainerProps;
	loading?: boolean;
	/** 还有被收起的会话时的下一步；缺省表示已全部显示。 */
	more?: SessionListMoreCommand;
	/** Shared sidebar scroller, used to keep the active session in view. */
	scrollParent: HTMLElement | null;
	sessions: readonly T[];
	renderSession: (session: T) => ReactNode;
}

const FOOTER_BUTTON_CLASS =
	"flex items-center gap-1 rounded-lg px-2.5 py-[6px] text-left text-[12px] text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground";

const MORE_ICONS: Record<SessionListMoreCommand["kind"], string> = {
	expand: "icon-[solar--alt-arrow-down-linear]",
	viewAll: "icon-[solar--square-arrow-right-up-linear]",
};

function SessionListFooterButton({
	command,
	icon,
	grow,
}: {
	command: SessionListCommand;
	icon: string;
	/** 占满整行并与会话标题对齐；与另一个按钮并排时让出空间。 */
	grow: boolean;
}): JSX.Element {
	return (
		<button
			type="button"
			onClick={command.onSelect}
			className={cn(FOOTER_BUTTON_CLASS, grow ? "min-w-0 flex-1 pl-[36px]" : "shrink-0")}
		>
			<span aria-hidden="true" className={cn(icon, "h-3.5 w-3.5 shrink-0")} />
			<span className="truncate">{command.label}</span>
		</button>
	);
}

export function ProjectSessionsView<T extends ProjectSessionsViewItem>({
	collapse,
	empty,
	expanded,
	listDragProps,
	loading = false,
	more,
	scrollParent,
	sessions,
	renderSession,
}: ProjectSessionsViewProps<T>): JSX.Element {
	// 侧栏里最多铺开有限条会话，行全部挂载，自动滚动直接找已挂载的选中行，不需要虚拟列表。
	const virtuosoRef = useRef<VirtuosoHandle>(null);
	const showSessions = expanded && !loading;
	const activeIndex = showSessions ? sessions.findIndex((session) => session.active) : -1;
	const activeKey = activeIndex >= 0 ? sessions[activeIndex]?.key : undefined;
	useActiveSessionAutoScroll({ activeIndex, activeKey, enabled: showSessions, scrollParent, virtuosoRef });

	// Commit space in the shared scroller immediately. Only the list surface animates.
	return (
		<div className="overflow-clip" hidden={!showSessions}>
			{showSessions && (
				<div
					className="mt-px space-y-px animate-in fade-in slide-in-from-top-1 duration-150 ease-out motion-reduce:animate-none"
					onDragLeave={listDragProps?.onDragLeave}
					onDragOver={listDragProps?.onDragOver}
					onDrop={listDragProps?.onDrop}
				>
					{sessions.length === 0 ? empty : sessions.map((session) => renderSession(session))}
					{(more || collapse) && (
						<div className="flex items-center">
							{more && <SessionListFooterButton command={more} icon={MORE_ICONS[more.kind]} grow />}
							{collapse && (
								<SessionListFooterButton
									command={collapse}
									icon="icon-[solar--alt-arrow-up-linear]"
									grow={!more}
								/>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
