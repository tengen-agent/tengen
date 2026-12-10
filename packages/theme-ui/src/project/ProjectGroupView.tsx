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
			<ProjectRowView
				{...projectRow}
				draggable={drag?.draggable}
				loading={sessions.loading}
				onDragEnd={drag?.onDragEnd}
				onDragStart={drag?.onDragStart}
				onInteract={handleProjectInteract}
				rowRef={projectRowRef}
			/>
			<ProjectSessionsView {...sessions} empty={emptySessions} />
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
