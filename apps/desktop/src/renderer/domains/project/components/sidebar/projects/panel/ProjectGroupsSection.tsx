import { useVerticalDragSort } from "@tengen-agent/theme-ui/project/useVerticalDragSort";
import { useCallback, useMemo } from "react";
import { moveKeyBefore } from "../../../../services/sidebar-session-order";
import { ProjectGroup } from "../ProjectGroup";
import type { ProjectsPanelModel } from "./types";

/** 侧边栏项目拖拽的自定义 MIME，与会话/导航/文件拖拽隔离。 */
export const SIDEBAR_PROJECT_DRAG_MIME = "application/x-tengen-sidebar-project";

interface ProjectGroupsSectionProps {
	model: ProjectsPanelModel;
	scrollParent: HTMLElement | null;
}

export function ProjectGroupsSection({
	model,
	scrollParent,
}: ProjectGroupsSectionProps): JSX.Element {
	const projectCwds = useMemo(
		() => model.orderedProjects.map((item) => (item.kind === "normal" ? item.project.cwd : item.entry.project.cwd)),
		[model.orderedProjects],
	);
	const handleMoveProject = useCallback(
		(fromCwd: string, beforeCwd: string | null) => {
			const next = moveKeyBefore(projectCwds, fromCwd, beforeCwd);
			if (next) model.actions.reorderProjects(next);
		},
		[model.actions, projectCwds],
	);
	const drag = useVerticalDragSort({
		mime: SIDEBAR_PROJECT_DRAG_MIME,
		scopeId: "sidebar-projects",
		keys: projectCwds,
		scrollParent,
		onMove: handleMoveProject,
	});

	return (
		<div {...drag.containerProps}>
			{model.orderedProjects.map((item) => {
				if (item.kind === "normal") {
					const { project } = item;
					return (
						<ProjectGroup
							key={project.cwd}
							project={project}
							scrollParent={scrollParent}
							sessions={model.projectSessions(project.cwd)}
							isExpanded={model.expandedProjects.has(project.cwd)}
							sessionsLoading={model.projectSessionsLoading(project.cwd)}
							isActive={model.actions.isProjectActive(project.cwd)}
							activeSessionPath={model.activeSessionPath}
							activeTeamSessionId={model.activeTeamSessionId}
							dragHandlers={drag.handlers}
							dragging={drag.draggingKey === project.cwd}
							dropPosition={drag.getDropPosition(project.cwd)}
							onExpand={model.actions.expandProject}
							onCollapse={model.actions.collapseProject}
							onNavigateProject={model.actions.navigateProject}
							onNewSession={model.actions.batchNewSession}
							onSelectSession={model.actions.selectSession}
							onRenameSession={model.actions.renameSession}
						/>
					);
				}
				const { project, sessions } = item.entry;
				return (
					<ProjectGroup
						key={project.cwd}
						project={project}
						scrollParent={scrollParent}
						sessions={sessions}
						isExpanded={model.expandedBatchProjects.has(project.cwd)}
						sessionsLoading={false}
						isActive={model.actions.isProjectActive(project.cwd)}
						activeSessionPath={model.activeSessionPath}
						activeTeamSessionId=""
						dragHandlers={drag.handlers}
						dragging={drag.draggingKey === project.cwd}
						dropPosition={drag.getDropPosition(project.cwd)}
						onExpand={model.actions.expandBatchProject}
						onCollapse={model.actions.collapseBatchProject}
						onNavigateProject={model.actions.navigateProject}
						onNewSession={model.actions.batchNewSession}
						onSelectSession={model.actions.selectBatchSession}
						onRenameSession={model.actions.renameSession}
					/>
				);
			})}
		</div>
	);
}
