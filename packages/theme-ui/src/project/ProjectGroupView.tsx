import { cn } from "@tengen-agent/ui/utils";
import { useRef, type JSX, type ReactNode } from "react";
import { ProjectRowView, type ProjectRowViewProps } from "./ProjectRowView";
import { ProjectSessionsView, type ProjectSessionsViewProps } from "./ProjectSessionsView";
import {
	prepareSidebarSelection,
	useExpandedProjectAutoScroll,
} from "./useActiveSessionAutoScroll";
import type { VerticalDragItemProps } from "./useVerticalDragSort";

export interface ProjectGroupViewProps<T extends { key: string }> {
	drag?: VerticalDragItemProps;
	projectRow: ProjectRowViewProps;
	sessions: Omit<ProjectSessionsViewProps<T>, "empty">;
	/** Empty sessions label node. */
	emptySessions: ReactNode;
}

export function ProjectGroupView<T extends { key: string }>({
	drag,
	projectRow,
	sessions,
	emptySessions,
}: ProjectGroupViewProps<T>): JSX.Element {
	const projectRowRef = useRef<HTMLDivElement>(null);
	useExpandedProjectAutoScroll({
		expanded: projectRow.expanded,
		projectRowRef,
		scrollParent: sessions.scrollParent,
	});
	const handleProjectInteract = (): void => {
		if (projectRowRef.current) prepareSidebarSelection(projectRowRef.current);
	};
	// 从长列表中段或底部收起后内容会骤然变短，把项目行带回视野，避免用户停在别的项目中间。
	const collapse = sessions.collapse;
	const collapseSessions = collapse
		? {
				label: collapse.label,
				onSelect: () => {
					collapse.onSelect();
					handleProjectInteract();
				},
			}
		: undefined;

	return (
		<div
			className={cn("project-group-contain relative mb-1", drag?.dragging && "opacity-40")}
			onDragOver={drag?.onDragOver}
			onDrop={drag?.onDrop}
		>
			{drag?.dropPosition === "before" && (
				<span
					aria-hidden="true"
					data-drop-indicator="before"
					className="pointer-events-none absolute inset-x-1 -top-px z-30 h-px bg-primary"
				/>
			)}
			{/* 展开超出默认条数时项目行吸顶：滚动到列表中段仍能看到所属项目并一键收起。
			    侧栏底边有滚动渐隐遮罩，吸底的按钮会被淡出，所以放在顶部。 */}
			<div className={cn(collapseSessions && "sticky top-0 z-10 rounded-lg bg-muted/80 backdrop-blur-sm")}>
				<ProjectRowView
					{...projectRow}
					collapseSessions={collapseSessions}
					draggable={drag?.draggable}
					loading={sessions.loading}
					onDragEnd={drag?.onDragEnd}
					onDragStart={drag?.onDragStart}
					onInteract={handleProjectInteract}
					rowRef={projectRowRef}
				/>
			</div>
			<ProjectSessionsView {...sessions} collapse={collapseSessions} empty={emptySessions} />
			{drag?.dropPosition === "after" && (
				<span
					aria-hidden="true"
					data-drop-indicator="after"
					className="pointer-events-none absolute inset-x-1 -bottom-px z-30 h-px bg-primary"
				/>
			)}
		</div>
	);
}
