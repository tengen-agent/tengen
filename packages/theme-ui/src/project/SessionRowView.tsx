import { cn } from "@tengen-agent/ui/utils";
import { memo, type JSX } from "react";
import { AvatarStackView } from "../shared/AvatarStackView";
import { SessionStatusIcon } from "../sidebar/SessionStatusIcon";
import { IMMEDIATE_SESSION_SELECTION_STYLE } from "./session-row-transition";
import { SessionDraftIndicator } from "./SessionDraftIndicator";
import { SessionRenameInputView } from "./SessionRenameInputView";
import {
	SESSION_ROW_CONTENT_FADE_CLASS,
	SessionRowMoreButton,
} from "./SessionRowMoreButton";
import { SessionTitleMarquee } from "./SessionTitleMarquee";
import { SessionUnreadIndicator } from "./SessionUnreadIndicator";
import { prepareSidebarSelection } from "./useActiveSessionAutoScroll";
import type { VerticalDragItemProps } from "./useVerticalDragSort";

export interface SessionRowViewProps {
	active: boolean;
	drag?: VerticalDragItemProps;
	label: string;
	/** Optional source-specific icon, used by non-session conversation sources such as Agent Teams. */
	iconClassName?: string;
	/** Optional grouped-participant context rendered at the trailing edge. */
	trailingAvatarUrls?: readonly string[];
	/** On-disk session path; used for fly-to-sidebar targeting. */
	sessionPath?: string;
	/** Tooltip / secondary label (e.g. forked-from preview). */
	titleExtra?: string;
	/** Session was forked from another session. */
	forked?: boolean;
	/** Accessible name for the hover "more" trigger. */
	moreLabel?: string;
	/** Session has unsent composer draft content (rendered only while inactive). */
	hasDraft?: boolean;
	/** Localized tooltip / accessible label for the draft indicator. */
	draftLabel?: string;
	onOpenContextMenu: (event: React.MouseEvent) => void;
	onRename: (name: string) => void;
	onRenameDone: () => void;
	onSelect: () => void;
	pinned?: boolean;
	renaming: boolean;
	running: boolean;
	scheduled: boolean;
	/** 会话正等着用户处理；优先于 running/scheduled，左侧换成停转的琥珀色问号。 */
	waiting?: boolean;
	/** 一轮已结束但用户还没打开看；让位于 waiting/running，压过 scheduled 与来源图标。 */
	unread?: boolean;
	/** Localized tooltip / accessible label for the unread indicator. */
	unreadLabel?: string;
	/** 自动化会话组组头：本组运行次数。存在时整行点击即展开/收起，不提供更多菜单。 */
	groupCount?: number;
	groupExpanded?: boolean;
	/** 会话组展开后的组员行，缩进一级。 */
	nested?: boolean;
}

/**
 * memo：切换会话时只有「上一条」「下一条」两行的 active 变了，其余行的 props 完全一致。
 * 没有 memo 时整份会话列表会跟着重渲染一遍。前提是调用方传的回调引用稳定。
 */
export const SessionRowView = memo(function SessionRowView({
	active,
	drag,
	label,
	iconClassName,
	trailingAvatarUrls,
	sessionPath,
	titleExtra,
	forked,
	moreLabel,
	hasDraft = false,
	draftLabel,
	onOpenContextMenu,
	onRename,
	onRenameDone,
	onSelect,
	pinned = false,
	renaming,
	running,
	scheduled,
	waiting = false,
	unread = false,
	unreadLabel,
	groupCount,
	groupExpanded,
	nested = false,
}: SessionRowViewProps): JSX.Element {
	const showDraft = hasDraft && !active;
	const showUnread = unread && !waiting && !running;
	const tooltipExtra = [titleExtra, showUnread ? unreadLabel : undefined, showDraft ? draftLabel : undefined]
		.filter(Boolean)
		.join("\n");
	const title = renaming ? undefined : tooltipExtra ? `${label}\n${tooltipExtra}` : label;
	const effectiveDrag = renaming || nested ? undefined : drag;
	return (
		<div
			className={cn("group/session-row relative", effectiveDrag?.dragging && "opacity-40")}
			draggable={effectiveDrag?.draggable}
			onDragStart={effectiveDrag?.onDragStart}
			onDragEnd={effectiveDrag?.onDragEnd}
			onDragOver={effectiveDrag?.onDragOver}
			onDrop={effectiveDrag?.onDrop}
		>
			{effectiveDrag?.dropPosition === "before" && (
				<span
					aria-hidden="true"
					data-drop-indicator="before"
					className="pointer-events-none absolute inset-x-1 -top-px z-30 h-px bg-primary"
				/>
			)}
			<button
				type="button"
				data-session-active={active ? "true" : undefined}
				aria-expanded={groupCount !== undefined ? groupExpanded === true : undefined}
				data-session-path={sessionPath || undefined}
				onClick={(event) => {
					if (renaming) return;
					prepareSidebarSelection(event.currentTarget);
					onSelect();
				}}
				onContextMenu={groupCount !== undefined ? (event) => event.preventDefault() : onOpenContextMenu}
				className={cn(
					// 34px matches ProjectRowView's 10px padding, 16px icon and 8px gap.
					"relative grid w-full grid-cols-[34px_minmax(0,1fr)] items-center rounded-lg py-[6px] pr-2.5 text-left",
					nested && "pl-4",
					active ? "bg-accent text-foreground" : "hover:bg-accent/50",
				)}
				style={IMMEDIATE_SESSION_SELECTION_STYLE}
			>
				{renaming ? (
					<SessionRenameInputView
						className="col-start-2 min-w-0 truncate rounded-[3px] border border-input bg-accent/50 text-[13px] text-foreground outline-none"
						initialValue={label}
						onCancel={onRenameDone}
						onCommit={onRename}
					/>
				) : (
					<>
						{/* 不在容器上 aria-hidden：未读点带可访问名称，其余图标都是无文本的空 span。 */}
						<span className="flex items-center justify-end gap-0.5 pr-1">
							{pinned ? (
								<span aria-hidden="true" className="icon-[solar--pin-linear] h-3.5 w-3.5 shrink-0 text-primary/80" />
							) : null}
							{waiting ? (
								<SessionStatusIcon active={active} running={running} scheduled={scheduled} waiting />
							) : showUnread ? (
								<SessionUnreadIndicator label={unreadLabel} />
							) : forked && !running && !scheduled ? (
								<span
									data-session-leading-icon="true"
									className={cn(
										"icon-[mdi--source-fork] h-3.5 w-3.5 shrink-0",
										active ? "text-primary/80" : "text-muted-foreground/60",
									)}
								/>
							) : iconClassName && !running && !scheduled ? (
								<span
									data-session-leading-icon="true"
									className={cn(
										iconClassName,
										"h-3.5 w-3.5 shrink-0",
										active ? "text-foreground/70" : "text-muted-foreground/50",
									)}
								/>
							) : running || scheduled ? (
								<SessionStatusIcon active={active} running={running} scheduled={scheduled} />
							) : null}
						</span>
						<div className={cn("flex min-w-0 items-center gap-2", SESSION_ROW_CONTENT_FADE_CLASS)}>
							<SessionTitleMarquee
								className={cn(
									"text-[13px]",
									active ? "font-semibold text-foreground" : showUnread ? "font-medium text-foreground" : "text-foreground",
								)}
								label={label}
								title={title}
							/>
							{trailingAvatarUrls && trailingAvatarUrls.length > 0 ? (
								<AvatarStackView avatarUrls={trailingAvatarUrls} />
							) : null}
							{showDraft ? <SessionDraftIndicator label={draftLabel} /> : null}
							{groupCount !== undefined ? (
								<>
									<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/60">{groupCount}</span>
									<span
										aria-hidden="true"
										className={cn(
											"icon-[mdi--chevron-right] h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-transform",
											groupExpanded && "rotate-90",
										)}
									/>
								</>
							) : null}
						</div>
					</>
				)}
			</button>
			{renaming || groupCount !== undefined ? null : (
				<SessionRowMoreButton
					className="rounded-r-lg"
					label={moreLabel}
					onOpen={onOpenContextMenu}
				/>
			)}
			{effectiveDrag?.dropPosition === "after" && (
				<span
					aria-hidden="true"
					data-drop-indicator="after"
					className="pointer-events-none absolute inset-x-1 -bottom-px z-30 h-px bg-primary"
				/>
			)}
		</div>
	);
});
