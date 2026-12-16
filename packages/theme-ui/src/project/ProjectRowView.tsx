import { cn } from "@tengen-agent/ui/utils";
import { type DragEvent, useId, type JSX, type Ref } from "react";
import { RunningPulseDot } from "../sidebar/RunningPulseDot";
import { UnreadDot } from "../sidebar/UnreadDot";
import { WaitingPulseBadge } from "../sidebar/WaitingPulseBadge";
import { PROJECT_TYPE_ICONS, type ProjectTypeIconKey, REMOTE_PROJECT_ICON, type SessionListCommand } from "./types";

export interface ProjectRowViewProps {
	badge?: string;
	/** 会话列表已展开超出默认条数时，在项目行上也提供收起，滚动到列表中段时不必再找底部按钮。 */
	collapseSessions?: SessionListCommand;
	displayName: string;
	draggable?: boolean;
	expanded: boolean;
	hasRunning: boolean;
	/** 组内有会话正等着用户处理；优先于运行灯。 */
	hasWaiting?: boolean;
	/** 组内有会话跑完还没看；让位于等待与运行灯。 */
	hasUnread?: boolean;
	isActive: boolean;
	loading?: boolean;
	newSessionTitle: string;
	onCollapse: () => void;
	onDragEnd?: () => void;
	onDragStart?: (event: DragEvent<HTMLElement>) => void;
	onExpand: () => void;
	onInteract?: () => void;
	onNavigateProject: () => void;
	onNewSession: () => void;
	onOpenContextMenu: (event: React.MouseEvent) => void;
	projectCwd: string;
	projectType: ProjectTypeIconKey;
	/** 远程（SSH）项目：折叠态用服务器图标替代项目类型图标。 */
	remote?: boolean;
	rowRef?: Ref<HTMLDivElement>;
}

export function ProjectRowView({
	badge,
	collapseSessions,
	displayName,
	draggable,
	expanded,
	hasRunning,
	hasWaiting = false,
	hasUnread = false,
	isActive,
	loading = false,
	newSessionTitle,
	onCollapse,
	onDragEnd,
	onDragStart,
	onExpand,
	onInteract,
	onNavigateProject,
	onNewSession,
	onOpenContextMenu,
	projectCwd,
	projectType,
	remote = false,
	rowRef,
}: ProjectRowViewProps): JSX.Element {
	const labelId = useId();

	return (
		<div
			ref={rowRef}
			draggable={draggable}
			onDragStart={onDragStart}
			onDragEnd={onDragEnd}
			className={cn(
				"group flex w-full items-center gap-2 rounded-lg px-2.5 py-[6px] text-left transition-colors duration-100",
				isActive ? "bg-accent text-foreground" : "hover:bg-accent/50",
			)}
			title={projectCwd}
			onContextMenu={onOpenContextMenu}
		>
			<button
				type="button"
				aria-labelledby={labelId}
				aria-expanded={expanded}
				aria-busy={expanded && loading}
				onClick={() => {
					onInteract?.();
					if (expanded) onCollapse();
					else onExpand();
				}}
				className="relative flex shrink-0 items-center justify-center"
			>
				<span
					className={cn(
						expanded && loading
							? "icon-[mdi--loading] motion-safe:animate-spin"
							: expanded
								? "icon-[solar--alt-arrow-down-linear]"
								: remote
									? REMOTE_PROJECT_ICON
									: PROJECT_TYPE_ICONS[projectType],
						"h-4 w-4 text-foreground",
					)}
				/>
				{hasWaiting ? <WaitingPulseBadge /> : hasRunning ? <RunningPulseDot /> : hasUnread ? <UnreadDot /> : null}
			</button>
			<button
				id={labelId}
				type="button"
				onClick={() => {
					onInteract?.();
					if (!expanded) {
						onExpand();
					}
					onNavigateProject();
				}}
				className={cn(
					"min-w-0 flex-1 truncate text-left text-[13px] font-medium",
					isActive ? "font-semibold text-foreground" : "text-foreground",
				)}
			>
				{displayName}
			</button>
			<div className="relative flex shrink-0 items-center gap-0.5">
				{collapseSessions && (
					<button
						type="button"
						title={collapseSessions.label}
						aria-label={collapseSessions.label}
						onClick={(event) => {
							event.stopPropagation();
							collapseSessions.onSelect();
						}}
						className="flex h-[18px] w-[18px] items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
					>
						<span aria-hidden="true" className="icon-[solar--alt-arrow-up-linear] h-3 w-3" />
					</button>
				)}
				{badge && (
					<span className="rounded-sm bg-accent px-1 py-px text-[10px] text-muted-foreground group-hover:hidden">
						{badge}
					</span>
				)}
				<button
					type="button"
					title={newSessionTitle}
					onClick={(event) => {
						event.stopPropagation();
						onNewSession();
					}}
					className={cn(
						"flex h-[18px] w-[18px] items-center justify-center rounded-[4px] text-foreground hover:bg-accent",
						badge ? "hidden group-hover:flex" : "opacity-0 group-hover:opacity-100",
					)}
				>
					<span className="icon-[solar--add-linear] h-3 w-3" />
				</button>
			</div>
		</div>
	);
}
