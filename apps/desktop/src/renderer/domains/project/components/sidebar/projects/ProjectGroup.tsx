import type { Project } from "@shared/store/atoms";
import { ProjectGroupView } from "@tengen-agent/theme-ui/project/ProjectGroupView";
import { SessionRowView } from "@tengen-agent/theme-ui/project/SessionRowView";
import type {
	VerticalDragHandlers,
	VerticalDragItemProps,
	VerticalDropPosition,
} from "@tengen-agent/theme-ui/project/useVerticalDragSort";
import { memo, useCallback, useMemo } from "react";
import {
	type ProjectGroupSessionView,
	useProjectGroupModel,
} from "../../../hooks/useProjectGroupModel";
import { useSidebarSessionDrag } from "../../../hooks/useSidebarSessionDrag";
import type { SidebarConversationInfo } from "../../../services/sidebar-conversation-projection";

/** 每行一个 memo 组件，per-row 回调在这里固定引用（理由同 DefaultSessionRow）。 */
const ProjectSessionRow = memo(function ProjectSessionRow({
	draftLabel,
	dragHandlers,
	dragging,
	dropPosition,
	item,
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
	item: ProjectGroupSessionView;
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
		<SessionRowView
			active={item.active}
			draftLabel={draftLabel}
			drag={drag}
			groupCount={item.groupCount}
			groupExpanded={item.groupExpanded}
			hasDraft={item.hasDraft}
			nested={item.nested}
			iconClassName={item.iconClassName}
			label={item.label}
			pinned={item.pinned}
			renaming={item.renaming}
			running={item.running}
			waiting={item.waiting}
			unread={item.unread}
			unreadLabel={unreadLabel}
			scheduled={item.scheduled}
			trailingAvatarUrls={item.trailingAvatarUrls}
			titleExtra={item.titleExtra}
			onOpenContextMenu={handleContextMenu}
			onRename={handleRename}
			onRenameDone={onRenameDone}
			onSelect={handleSelect}
		/>
	);
});

interface ProjectGroupProps {
	project: Project;
	scrollParent: HTMLElement | null;
	sessions: SidebarConversationInfo[];
	sessionsLoading: boolean;
	isExpanded: boolean;
	isActive?: boolean;
	activeSessionPath: string;
	activeTeamSessionId: string;
	dragHandlers?: VerticalDragHandlers;
	dragging?: boolean;
	dropPosition?: VerticalDropPosition | null;
	onExpand: (cwd: string) => void;
	onCollapse: (cwd: string) => void;
	onNavigateProject: (cwd: string) => void;
	onNewSession: (cwd: string) => void;
	onSelectSession: (cwd: string, session: SidebarConversationInfo) => void;
	onRenameSession: (cwd: string, sessionPath: string, name: string) => void;
}

export const ProjectGroup = memo(function ProjectGroup(props: ProjectGroupProps): JSX.Element {
	const model = useProjectGroupModel(props);
	const sessionDrag = useSidebarSessionDrag({
		scopeKey: model.sessionScopeKey,
		rows: model.sessionViews,
		unpinnedBaselineKeys: model.unpinnedBaselineKeys,
		scrollParent: props.scrollParent,
	});
	const projectCwd = model.project.cwd;
	const projectDrag = useMemo<VerticalDragItemProps | undefined>(() => {
		if (!props.dragHandlers) return undefined;
		return {
			draggable: true,
			dragging: props.dragging ?? false,
			dropPosition: props.dropPosition ?? null,
			onDragStart: (event) => props.dragHandlers?.onDragStart(event, projectCwd),
			onDragEnd: props.dragHandlers.onDragEnd,
			onDragOver: (event) => props.dragHandlers?.onDragOver(event, projectCwd),
			onDrop: (event) => props.dragHandlers?.onDrop(event, projectCwd),
		};
	}, [projectCwd, props.dragHandlers, props.dragging, props.dropPosition]);

	return (
		<ProjectGroupView
			drag={projectDrag}
			projectRow={{
				badge: model.projectBadge,
				displayName: model.displayName,
				expanded: model.expanded,
				hasRunning: model.hasRunning,
				hasWaiting: model.hasWaiting,
				hasUnread: model.hasUnread,
				isActive: model.isActive,
				newSessionTitle: model.newSessionTitle,
				onCollapse: model.actions.collapse,
				onExpand: model.actions.expand,
				onNavigateProject: model.actions.navigateProject,
				onNewSession: model.actions.newSession,
				onOpenContextMenu: model.actions.openProjectContextMenu,
				projectCwd: model.project.cwd,
				projectType: model.projectType,
				remote: model.remote,
			}}
			emptySessions={
				<p className="px-2.5 py-1.5 pl-[36px] text-[12px] text-muted-foreground">
					{model.noSessionsLabel}
				</p>
			}
			sessions={{
				expanded: model.expanded,
				hasMore: model.hasMoreSessions,
				listDragProps: sessionDrag.containerProps,
				loading: props.sessionsLoading,
				labels: model.showMoreLabels,
				onToggleShowAll: model.actions.toggleShowAll,
				scrollParent: props.scrollParent,
				sessions: model.sessionViews,
				showAll: model.showAllSessions,
				renderSession: (session) => (
					<ProjectSessionRow
						key={session.key}
						draftLabel={model.draftLabel}
						dragHandlers={sessionDrag.handlers}
						dragging={sessionDrag.draggingKey === session.key}
						dropPosition={sessionDrag.getDropPosition(session.key)}
						item={session}
						onOpenContextMenu={model.actions.openSessionContextMenu}
						onRename={model.actions.renameSession}
						onRenameDone={model.actions.renameDone}
						onSelect={model.actions.selectSession}
						onToggleGroup={model.actions.toggleGroup}
						unreadLabel={model.unreadLabel}
					/>
				),
			}}
		/>
	);
});
