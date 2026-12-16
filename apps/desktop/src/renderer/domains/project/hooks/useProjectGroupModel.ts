import { notifyTeamSessionsChanged } from "@shared/agent-teams/team-session-events";
import { resolveSessionStatus, type SessionActivity } from "@shared/lib/session-activity-status";
import { pathBasename } from "@shared/lib/utils";
import type { Project, ProjectType } from "@shared/store/atoms";
import {
	automationSessionLinksAtom,
	draftSessionKeysAtom,
	manageSessionsProjectAtom,
	pinnedSessionPathsAtom,
	projectContextMenuAtom,
	renamingSessionPathAtom,
	runningSessionPathsAtom,
	scheduledSessionPathsAtom,
	sessionContextMenuAtom,
	sessionDisplayLabel,
} from "@shared/store/atoms";
import { attentionSessionPathsAtom } from "@shared/store/attention-sessions-atoms";
import { pendingInteractionPathsAtom } from "@shared/store/pending-interactions-atoms";
import { isSshProjectUri } from "@tengen/ssh-transport/project-uri";
import type { SessionListMoreCommand } from "@tengen-agent/theme-ui/project";
import { DEFAULT_VISIBLE_SESSIONS } from "@tengen-agent/theme-ui/project/types";
import { useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type AutomationGroupRowFields,
	automationGroupContaining,
	collapseAutomationSessions,
	expandAutomationGroupRows,
} from "../services/automation-session-groups";
import {
	isSidebarConversationActive,
	type SidebarConversationInfo,
	sidebarConversationIdentity,
	sidebarConversationKey,
} from "../services/sidebar-conversation-projection";
import {
	buildSidebarSessionOrdering,
	SIDEBAR_SESSION_EXPAND_STEP,
	SIDEBAR_SESSION_MAX_VISIBLE,
} from "../services/sidebar-session-order";
import { reuseUnchangedSessionViews } from "./stableSessionViews";
import { useSidebarSessionOrder } from "./useSidebarSessionOrder";

export interface ProjectGroupSessionView extends AutomationGroupRowFields {
	key: string;
	path: string;
	label: string;
	active: boolean;
	renaming: boolean;
	running: boolean;
	/** 会话正等着用户处理；行内优先显示问号而不是旋转图标。 */
	waiting: boolean;
	/** 一轮已结束但用户还没打开看（不在跑也不在等）。 */
	unread: boolean;
	scheduled: boolean;
	pinned: boolean;
	hasDraft: boolean;
	iconClassName?: string;
	trailingAvatarUrls?: readonly string[];
	titleExtra?: string;
	session: SidebarConversationInfo;
}

interface UseProjectGroupModelArgs {
	activeSessionPath: string;
	activeTeamSessionId: string;
	isActive?: boolean;
	isExpanded: boolean;
	onCollapse: (cwd: string) => void;
	onExpand: (cwd: string) => void;
	onNavigateProject: (cwd: string) => void;
	onNewSession: (cwd: string) => void;
	onRenameSession: (cwd: string, sessionPath: string, name: string) => void;
	onSelectSession: (cwd: string, session: SidebarConversationInfo) => void;
	project: Project;
	sessions: SidebarConversationInfo[];
}

export function useProjectGroupModel({
	activeSessionPath,
	activeTeamSessionId,
	isActive = false,
	isExpanded,
	onCollapse,
	onExpand,
	onNavigateProject,
	onNewSession,
	onRenameSession,
	onSelectSession,
	project,
	sessions,
}: UseProjectGroupModelArgs) {
	const { t, i18n } = useTranslation("project");
	const setContextMenu = useSetAtom(sessionContextMenuAtom);
	const setProjectContextMenu = useSetAtom(projectContextMenuAtom);
	const renamingSessionPath = useAtomValue(renamingSessionPathAtom);
	const setRenamingSessionPath = useSetAtom(renamingSessionPathAtom);
	const viewCacheRef = useRef(new Map<string, ProjectGroupSessionView>());
	// 「展开更多」追加的条数；分批展开到上限后改为打开「管理会话」。
	const [extraVisibleCount, setExtraVisibleCount] = useState(0);
	const expandedActiveGroupRef = useRef<string | null>(null);
	const setManageSessionsProject = useSetAtom(manageSessionsProjectAtom);
	const runningSessionPaths = useAtomValue(runningSessionPathsAtom);
	const pendingInteractionPaths = useAtomValue(pendingInteractionPathsAtom);
	const attentionSessionPaths = useAtomValue(attentionSessionPathsAtom);
	const activity = useMemo<SessionActivity>(
		() => ({
			runningPaths: runningSessionPaths,
			waitingPaths: pendingInteractionPaths,
			attentionPaths: attentionSessionPaths,
		}),
		[attentionSessionPaths, pendingInteractionPaths, runningSessionPaths],
	);
	const pinnedSessionPaths = useAtomValue(pinnedSessionPathsAtom);
	const scheduledSessionPaths = useAtomValue(scheduledSessionPathsAtom);
	const draftSessionKeys = useAtomValue(draftSessionKeysAtom);
	const scheduledBasenames = useMemo(() => {
		const basenames = new Set<string>();
		for (const path of scheduledSessionPaths) basenames.add(path.slice(path.lastIndexOf("/") + 1));
		return basenames;
	}, [scheduledSessionPaths]);
	const projectHasRunning = useMemo(
		() => sessions.some((session) => runningSessionPaths.has(session.path)),
		[sessions, runningSessionPaths],
	);
	// 有会话在等用户处理时优先报等待，项目行据此把运行点换成问号。
	const projectHasWaiting = useMemo(
		() => sessions.some((session) => pendingInteractionPaths.has(session.path)),
		[sessions, pendingInteractionPaths],
	);
	// 项目折叠后会话行不可见，靠项目行上的未读点提示「里面有结果没看」。
	const projectHasUnread = useMemo(
		() => sessions.some((session) => resolveSessionStatus(session.path, activity) === "unread"),
		[sessions, activity],
	);
	// 同一自动化「每次新建会话」产生的会话折叠成一行，排序与「显示更多」都按折叠后的行数算。
	const automationLinks = useAtomValue(automationSessionLinksAtom);
	const collapsed = useMemo(
		() => collapseAutomationSessions(sessions, automationLinks, pinnedSessionPaths),
		[automationLinks, pinnedSessionPaths, sessions],
	);
	const [expandedTaskIds, setExpandedTaskIds] = useState<ReadonlySet<string>>(() => new Set<string>());
	const sessionScopeKey = `project:${project.cwd}`;
	const orderKeyOf = useCallback(
		(session: SidebarConversationInfo): string => {
			const group = collapsed.groupsByHeadPath.get(session.path);
			return group ? `automation-group:${group.taskId}` : sidebarConversationKey(session);
		},
		[collapsed.groupsByHeadPath],
	);
	const sessionOrder = useSidebarSessionOrder(sessionScopeKey, orderKeyOf);
	const activeConversationKey = activeTeamSessionId
		? `agent-team:${activeTeamSessionId}`
		: activeSessionPath
			? `conversation:${activeSessionPath}`
			: "";
	// 正在看的会话藏在自动化会话组里时，以组头的位置代表它。
	const activeGroup = useMemo(() => {
		const taskId = activeTeamSessionId
			? undefined
			: automationGroupContaining(collapsed.groupsByHeadPath, activeSessionPath);
		if (!taskId) return undefined;
		const headPath = [...collapsed.groupsByHeadPath].find(([, group]) => group.taskId === taskId)?.[0];
		return headPath ? { taskId, headPath } : undefined;
	}, [activeSessionPath, activeTeamSessionId, collapsed.groupsByHeadPath]);
	const isActiveRow = useCallback(
		(session: SidebarConversationInfo): boolean =>
			activeGroup
				? session.path === activeGroup.headPath
				: activeConversationKey !== "" && sidebarConversationKey(session) === activeConversationKey,
		[activeConversationKey, activeGroup],
	);
	const ordering = useMemo(
		() =>
			buildSidebarSessionOrdering(
				collapsed.sessions,
				pinnedSessionPaths,
				{
					defaultVisibleCount: DEFAULT_VISIBLE_SESSIONS,
					extraVisibleCount,
					maxVisibleCount: SIDEBAR_SESSION_MAX_VISIBLE,
					// 正在看的会话落在收起区时只补这一行，不再整组展开。
					isRevealed: isActiveRow,
				},
				sessionOrder,
			),
		[collapsed.sessions, extraVisibleCount, isActiveRow, pinnedSessionPaths, sessionOrder],
	);
	const revealedKey = ordering.revealed ? orderKeyOf(ordering.revealed) : undefined;
	const unpinnedBaselineKeys = useMemo(
		() => ordering.all.filter((session) => !pinnedSessionPaths.has(session.path)).map(orderKeyOf),
		[orderKeyOf, ordering.all, pinnedSessionPaths],
	);

	useEffect(() => {
		if (!isExpanded) setExtraVisibleCount(0);
	}, [isExpanded]);

	// 每打开一个会话只自动展开一次它所在的会话组；之后的普通刷新不再重复展开，尊重用户手动收起。
	useEffect(() => {
		if (!activeConversationKey) {
			expandedActiveGroupRef.current = null;
			return;
		}
		if (expandedActiveGroupRef.current === activeConversationKey) return;
		if (!ordering.all.some(isActiveRow)) return;
		expandedActiveGroupRef.current = activeConversationKey;
		const taskId = activeGroup?.taskId;
		if (taskId) setExpandedTaskIds((prev) => (prev.has(taskId) ? prev : new Set(prev).add(taskId)));
	}, [activeConversationKey, activeGroup, isActiveRow, ordering.all]);

	const displayName = project.name ?? pathBasename(project.cwd);
	const projectType = project.type;
	const projectBadge = getProjectBadge(project, projectType, t);
	const isRemoteProject = isSshProjectUri(project.cwd);

	// t 在 changeLanguage 后可能保持同一引用；读 i18n.language 强制语言切换时重算未命名团队会话文案。
	const sessionViews: ProjectGroupSessionView[] = useMemo(() => {
		void i18n.language;
		const toView = (session: SidebarConversationInfo): ProjectGroupSessionView => {
			const identity = sidebarConversationIdentity(session, {
				conversationLabel: session.kind === "conversation" ? sessionDisplayLabel(session) : undefined,
				untitledTeamLabel: t("sidebar.session.untitledTeam"),
			});
			const isSessionActive = isSidebarConversationActive(session, activeSessionPath, activeTeamSessionId);
			const isRunning = runningSessionPaths.has(session.path);
			const isWaiting = pendingInteractionPaths.has(session.path);
			const isSchedule =
				identity.mutable &&
				(scheduledSessionPaths.has(session.path) ||
					scheduledBasenames.has(session.path.slice(session.path.lastIndexOf("/") + 1)));
			return {
				key: identity.key,
				path: session.path,
				label: identity.label,
				active: isSessionActive,
				pinned: pinnedSessionPaths.has(session.path),
				hasDraft: !isSessionActive && draftSessionKeys.has(identity.key),
				renaming: identity.mutable && renamingSessionPath === session.path,
				running: isRunning,
				waiting: isWaiting,
				unread: resolveSessionStatus(session.path, activity) === "unread",
				scheduled: isSchedule,
				iconClassName: identity.iconClassName,
				trailingAvatarUrls: identity.trailingAvatarUrls,
				titleExtra: identity.titleExtra,
				session,
			};
		};
		const next = expandAutomationGroupRows(
			ordering.visible.map(toView),
			collapsed.groupsByHeadPath,
			expandedTaskIds,
			toView,
		);
		// 未变的行还回旧引用，让下游行组件的 memo 生效。
		return reuseUnchangedSessionViews(viewCacheRef.current, next);
	}, [
		activeSessionPath,
		activeTeamSessionId,
		activity,
		collapsed.groupsByHeadPath,
		draftSessionKeys,
		expandedTaskIds,
		i18n.language,
		renamingSessionPath,
		runningSessionPaths,
		pendingInteractionPaths,
		pinnedSessionPaths,
		scheduledBasenames,
		scheduledSessionPaths,
		t,
		ordering.visible,
	]);
	// 补位行不在连续窗口里；若参与拖拽，手动排序会按它的远处槽位回填，把别的会话挤到后面去。
	const sessionDragRows = useMemo(
		() => (revealedKey ? sessionViews.filter((view) => view.key !== revealedKey) : sessionViews),
		[revealedKey, sessionViews],
	);

	// per-row 回调必须引用稳定，否则行组件的 memo 永远命中不了。
	const projectCwd = project.cwd;
	const collapse = useCallback(() => onCollapse(projectCwd), [onCollapse, projectCwd]);
	const expand = useCallback(() => onExpand(projectCwd), [onExpand, projectCwd]);
	const navigateProject = useCallback(() => onNavigateProject(projectCwd), [onNavigateProject, projectCwd]);
	const newSession = useCallback(() => onNewSession(projectCwd), [onNewSession, projectCwd]);
	const openProjectContextMenu = useCallback(
		(event: React.MouseEvent) => {
			event.preventDefault();
			setProjectContextMenu({ x: event.clientX, y: event.clientY, project });
		},
		[project, setProjectContextMenu],
	);
	const openSessionContextMenu = useCallback(
		(event: React.MouseEvent, session: SidebarConversationInfo) => {
			event.preventDefault();
			setContextMenu({
				x: event.clientX,
				y: event.clientY,
				session,
				allowMutations: true,
				canTag: false,
			});
		},
		[setContextMenu],
	);
	const renameDone = useCallback(() => setRenamingSessionPath(null), [setRenamingSessionPath]);
	const renameSessionByPath = useCallback(
		(session: SidebarConversationInfo, name: string) => {
			if (session.kind === "conversation") {
				onRenameSession(projectCwd, session.path, name);
				return;
			}
			void window.tengen.agentTeams
				.renameSession({ id: session.teamSessionId, coordinationSessionPath: session.path }, name)
				.then(() => {
					notifyTeamSessionsChanged(session.teamId);
				});
		},
		[onRenameSession, projectCwd],
	);
	const selectSessionByPath = useCallback(
		(session: SidebarConversationInfo) => onSelectSession(projectCwd, session),
		[onSelectSession, projectCwd],
	);
	const expandMoreSessions = useCallback(
		() => setExtraVisibleCount((count) => count + SIDEBAR_SESSION_EXPAND_STEP),
		[],
	);
	const collapseSessions = useCallback(() => setExtraVisibleCount(0), []);
	const viewAllSessions = useCallback(() => setManageSessionsProject(project), [project, setManageSessionsProject]);
	const toggleGroup = useCallback((taskId: string) => {
		setExpandedTaskIds((prev) => {
			const next = new Set(prev);
			if (!next.delete(taskId)) next.add(taskId);
			return next;
		});
	}, []);

	const moreSessions: SessionListMoreCommand | undefined = ordering.canExpandMore
		? {
				kind: "expand",
				label: t("sidebar.projects.expandMore", { count: ordering.hiddenCount }),
				onSelect: expandMoreSessions,
			}
		: ordering.hiddenCount > 0
			? {
					kind: "viewAll",
					label: t("sidebar.projects.viewAllSessions", { count: ordering.all.length }),
					onSelect: viewAllSessions,
				}
			: undefined;

	return {
		displayName,
		draftLabel: t("sidebar.session.draftTooltip"),
		unreadLabel: t("sidebar.session.unreadTooltip"),
		expanded: isExpanded,
		hasRunning: projectHasRunning,
		hasWaiting: projectHasWaiting,
		hasUnread: projectHasUnread,
		isActive,
		newSessionTitle: t("sidebar.nav.newSession"),
		noSessionsLabel: t("sidebar.projects.noSessions"),
		project,
		projectBadge,
		projectType,
		remote: isRemoteProject,
		sessionScopeKey,
		sessionViews,
		sessionDragRows,
		/** 为当前会话补位的那一行；它不在连续顺序里，不参与拖拽排序。 */
		revealedKey,
		unpinnedBaselineKeys,
		moreSessions,
		collapseSessions: ordering.canCollapse
			? { label: t("sidebar.projects.collapseSessions"), onSelect: collapseSessions }
			: undefined,
		actions: {
			collapse,
			expand,
			navigateProject,
			newSession,
			openProjectContextMenu,
			openSessionContextMenu,
			renameDone,
			renameSession: renameSessionByPath,
			selectSession: selectSessionByPath,
			toggleGroup,
		},
	};
}

function getProjectBadge(
	_project: Project,
	projectType: ProjectType,
	t: (key: "detail.typeBatch") => string,
): string | undefined {
	if (projectType === "normal") return undefined;
	return t("detail.typeBatch");
}
