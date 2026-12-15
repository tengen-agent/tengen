import { cn } from "@tengen-agent/ui/utils";
import { memo, type JSX } from "react";
import { AvatarStackView } from "../shared/AvatarStackView";
import { SessionStatusIcon } from "../sidebar/SessionStatusIcon";
import { ConversationTagDotsView } from "./ConversationTagDotsView";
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

export interface DefaultSessionRowViewProps {
	active: boolean;
	/** When false, context menu is ignored (e.g. claw filter). */
	contextMenuEnabled: boolean;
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
	/** 标题后的弱化短文本，例如平铺列表中会话所属的项目名。 */
	secondaryLabel?: string;
	/** Session was forked from another session. */
	forked?: boolean;
	/** Tag colors carried by this conversation; replaces the leading icon when present. */
	tagColors?: readonly string[];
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
	/** 一轮已结束但用户还没打开看；让位于 waiting/running，压过标签色点、scheduled 与其它行首图标。 */
	unread?: boolean;
	/** Localized tooltip / accessible label for the unread indicator. */
	unreadLabel?: string;
	/** 自动化会话组组头：本组运行次数。存在时整行点击即展开/收起，不提供更多菜单。 */
	groupCount?: number;
	groupExpanded?: boolean;
	/** 会话组展开后的组员行，缩进一级。 */
	nested?: boolean;
}

/** memo：理由同 SessionRowView——切换会话只改两行，其余行 props 未变。 */
export const DefaultSessionRowView = memo(function DefaultSessionRowView({
	active,
	contextMenuEnabled,
	drag,
	label,
	iconClassName,
	trailingAvatarUrls,
	sessionPath,
	titleExtra,
	secondaryLabel,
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
	tagColors,
}: DefaultSessionRowViewProps): JSX.Element {
	const showDraft = hasDraft && !active;
	const showUnread = unread && !waiting && !running;
	const tooltipExtra = [titleExtra, showUnread ? unreadLabel : undefined, showDraft ? draftLabel : undefined]
		.filter(Boolean)
		.join("\n");
	const title = renaming ? undefined : tooltipExtra ? `${label}\n${tooltipExtra}` : label;
	// 标签色点让位于「等你处理 / 正在运行 / 跑完未看 / 已排期」这类瞬时状态——它们是需要立刻读到的信号，
	// 标签则是长期归属，挤掉钉住/分叉图标即可。
	const showTagDots =
		!waiting && !running && !showUnread && !scheduled && tagColors !== undefined && tagColors.length > 0;
	const leadingIconClassName = running
		? "project-running-icon icon-[solar--refresh-linear] animate-spin"
		: scheduled
			? "icon-[solar--clock-circle-linear] text-primary/80"
			: forked
				? "icon-[mdi--source-fork]"
				: pinned
					? "icon-[solar--pin-linear] text-primary/80"
					: iconClassName;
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
				onContextMenu={(event) => {
					event.preventDefault();
					if (!contextMenuEnabled) return;
					onOpenContextMenu(event);
				}}
				className={cn(
					"flex w-full items-center gap-2 rounded-md py-[6px] pr-2.5 text-left",
					nested ? "pl-7" : "pl-2.5",
					active ? "bg-primary/15 text-foreground" : "hover:bg-accent/50",
				)}
				style={IMMEDIATE_SESSION_SELECTION_STYLE}
			>
				{renaming ? (
					<SessionRenameInputView
						initialValue={label}
						onCancel={onRenameDone}
						onCommit={onRename}
					/>
				) : (
					<div
						className={cn(
							"flex min-w-0 flex-1 items-center gap-2",
							SESSION_ROW_CONTENT_FADE_CLASS,
						)}
					>
						{waiting ? (
							<SessionStatusIcon active={active} running={running} scheduled={scheduled} waiting />
						) : showUnread ? (
							<SessionUnreadIndicator label={unreadLabel} />
						) : showTagDots ? (
							<ConversationTagDotsView colors={tagColors} />
						) : leadingIconClassName ? (
							<span
								data-session-leading-icon="true"
								aria-hidden="true"
								className={cn(
									leadingIconClassName,
									"h-3.5 w-3.5 shrink-0",
									active ? "text-foreground/70" : "text-muted-foreground/50",
								)}
							/>
						) : null}
						<SessionTitleMarquee
							className={cn(
								"text-[13px]",
								active ? "font-semibold text-foreground" : showUnread ? "font-medium text-foreground" : "text-foreground",
							)}
							label={label}
							title={title}
						/>
						{secondaryLabel ? (
							<span className="max-w-[45%] shrink-0 truncate text-[11px] text-muted-foreground/60">
								{secondaryLabel}
							</span>
						) : null}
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
				)}
			</button>
			{renaming || !contextMenuEnabled || groupCount !== undefined ? null : (
				<SessionRowMoreButton
					className="rounded-r-md"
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
