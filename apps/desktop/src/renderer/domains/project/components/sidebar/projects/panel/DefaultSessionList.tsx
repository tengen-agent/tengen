import type { DefaultConversationFilter } from "@shared/store/atoms";
import { DefaultSessionListView } from "@tengen-agent/theme-ui/project/DefaultSessionListView";
import { DefaultSessionRowView } from "@tengen-agent/theme-ui/project/DefaultSessionRowView";
import type {
	VerticalDragHandlers,
	VerticalDragItemProps,
	VerticalDropPosition,
} from "@tengen-agent/theme-ui/project/useVerticalDragSort";
import { memo, useCallback, useMemo } from "react";
import {
	type DefaultSessionListItemView,
	useDefaultSessionListModel,
} from "../../../../hooks/useDefaultSessionListModel";
import { useSidebarSessionDrag } from "../../../../hooks/useSidebarSessionDrag";
import type { SidebarConversationInfo } from "../../../../services/sidebar-conversation-projection";
import type { SidebarConversationOrigin } from "../../../../services/sidebar-flat-conversations";

/**
 * 每行一个 memo 组件，per-row 回调在这里用 useCallback 固定住。
 * 直接在 renderSession 里现造 onSelect/onRename/onOpenContextMenu 的话，
 * 三个箭头函数每次渲染都换引用，下游 DefaultSessionRowView 的 memo 会全部落空。
 */
const DefaultSessionRow = memo(function DefaultSessionRow({
	draftLabel,
	dragHandlers,
	dragging,
	dropPosition,
	item,
	contextMenuEnabled,
	moreLabel,
	onOpenContextMenu,
	onRename,
	onRenameDone,
	onSelect,
	onToggleGroup,
	unreadLabel,
}: {
	draftLabel: string;
	dragHandlers?: VerticalDragHandlers;
	dragging: boolean;
	dropPosition: VerticalDropPosition | null;
	item: DefaultSessionListItemView;
	contextMenuEnabled: boolean;
	moreLabel: string;
	onOpenContextMenu: (event: React.MouseEvent, session: SidebarConversationInfo) => void;
	onRename: (session: SidebarConversationInfo, name: string) => void;
	onRenameDone: () => void;
	onSelect: (session: SidebarConversationInfo) => void;
	onToggleGroup: (taskId: string) => void;
	unreadLabel: string;
}): JSX.Element {
	const { session, groupTaskId } = item;
	const handleContextMenu = useCallback(
		(event: React.MouseEvent) => onOpenContextMenu(event, session),
		[onOpenContextMenu, session],
	);
	const handleRename = useCallback((name: string) => onRename(session, name), [onRename, session]);
	// 自动化会话组组头：点击展开/收起历次运行，不直接打开某一次。
	const handleSelect = useCallback(
		() => (groupTaskId ? onToggleGroup(groupTaskId) : onSelect(session)),
		[groupTaskId, onSelect, onToggleGroup, session],
	);
	const drag = useMemo<VerticalDragItemProps | undefined>(() => {
		if (!dragHandlers || item.renaming || item.nested) return undefined;
		return {
			draggable: true,
			dragging,
			dropPosition,
			onDragStart: (event) => dragHandlers.onDragStart(event, item.key),
			onDragEnd: dragHandlers.onDragEnd,
			onDragOver: (event) => dragHandlers.onDragOver(event, item.key),
			onDrop: (event) => dragHandlers.onDrop(event, item.key),
		};
	}, [dragHandlers, dragging, dropPosition, item.key, item.nested, item.renaming]);

	return (
		<DefaultSessionRowView
			active={item.active}
			contextMenuEnabled={contextMenuEnabled && !groupTaskId}
			draftLabel={draftLabel}
			drag={drag}
			groupCount={item.groupCount}
			groupExpanded={item.groupExpanded}
			hasDraft={item.hasDraft}
			nested={item.nested}
			iconClassName={item.iconClassName}
			label={item.label}
			moreLabel={moreLabel}
			pinned={item.pinned}
			renaming={item.renaming}
			running={item.running}
			waiting={item.waiting}
			unread={item.unread}
			unreadLabel={unreadLabel}
			scheduled={item.scheduled}
			tagColors={item.tagColors}
			trailingAvatarUrls={item.trailingAvatarUrls}
			titleExtra={item.titleExtra}
			secondaryLabel={item.projectLabel}
			onOpenContextMenu={handleContextMenu}
			onRename={handleRename}
			onRenameDone={onRenameDone}
			onSelect={handleSelect}
		/>
	);
});

interface DefaultSessionListProps {
	activeSessionPath: string;
	activeTeamSessionId: string;
	className?: string;
	cwd: string;
	filter: DefaultConversationFilter;
	loading: boolean;
	onNewSession?: () => void;
	onRenameSession: (cwd: string, sessionPath: string, name: string) => void;
	onSelectSession: (cwd: string, session: SidebarConversationInfo) => void;
	projectOrigins?: ReadonlyMap<string, SidebarConversationOrigin>;
	scrollParent: HTMLElement | null;
	sessions: SidebarConversationInfo[];
}

export const DefaultSessionList = memo(function DefaultSessionList(
	props: DefaultSessionListProps,
): JSX.Element {
	const model = useDefaultSessionListModel(props);
	const renderedRows = model.showAll ? model.sessions : model.visibleSessions;
	const sessionDrag = useSidebarSessionDrag({
		scopeKey: model.sessionScopeKey,
		rows: renderedRows,
		unpinnedBaselineKeys: model.unpinnedBaselineKeys,
		scrollParent: props.scrollParent,
	});

	return (
		<DefaultSessionListView
			className={props.className}
			hasMore={model.hasMore}
			labels={model.labels}
			listDragProps={sessionDrag.containerProps}
			loading={props.loading}
			onEmptyAction={model.actions.emptyAction}
			onToggleShowAll={model.actions.toggleShowAll}
			scrollParent={props.scrollParent}
			sessions={model.sessions}
			showAll={model.showAll}
			totalCount={model.totalCount}
			visibleSessions={model.visibleSessions}
			renderSession={(item) => (
				<DefaultSessionRow
					key={item.key}
					draftLabel={model.labels.draft}
					dragHandlers={sessionDrag.handlers}
					dragging={sessionDrag.draggingKey === item.key}
					dropPosition={sessionDrag.getDropPosition(item.key)}
					item={item}
					contextMenuEnabled={model.contextMenuEnabled}
					moreLabel={model.labels.more}
					onOpenContextMenu={model.actions.openContextMenu}
					onRename={model.actions.rename}
					onRenameDone={model.actions.renameDone}
					onSelect={model.actions.select}
					onToggleGroup={model.actions.toggleGroup}
					unreadLabel={model.labels.unread}
				/>
			)}
		/>
	);
});
