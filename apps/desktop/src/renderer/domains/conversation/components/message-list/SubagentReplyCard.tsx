import { formatBackgroundWorkDuration } from "@shared/lib/background-work";
import { subagentErrorPresentation, subagentName } from "@shared/lib/subagent-presentation";
import { workflowProgressLabel, workflowStatusMeta } from "@shared/lib/workflow-status";
import type { SubagentTask } from "@shared/store/atoms";
import { useTranslation } from "react-i18next";

interface SubagentReplyCardProps {
	task: SubagentTask;
	now: number;
	onOpen: () => void;
}

export function SubagentReplyCard({ task, now, onOpen }: SubagentReplyCardProps) {
	const { t } = useTranslation("chat");
	const name = subagentName(task);
	const status = workflowStatusMeta(task.status, t);
	const progress = workflowProgressLabel(task);
	const duration =
		task.endedAt !== undefined || task.status === "running"
			? formatBackgroundWorkDuration(task.startedAt, task.endedAt, now, t)
			: "";
	const error = subagentErrorPresentation(task.errorMessage, t);
	const summary = task.status === "completed" ? task.finalText?.trim().slice(0, 200) : error?.label;
	return (
		<button
			type="button"
			onClick={onOpen}
			aria-label={t("subagentCard.openPanel", { name })}
			className="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors duration-200 hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
		>
			<span aria-hidden="true" className={`h-4 w-4 shrink-0 ${status.icon} ${status.className}`} />
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="truncate text-[13px] font-medium" title={name}>
					{name}
				</span>
				<span className="flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums text-muted-foreground">
					<span className={status.className}>{status.label}</span>
					<span className="truncate">{task.agentType}</span>
					{progress && <span>{progress}</span>}
					{duration && <span>{duration}</span>}
				</span>
				{summary && (
					<span className="truncate text-[12px] text-muted-foreground" title={error?.detail}>
						{summary}
					</span>
				)}
			</span>
			<span
				aria-hidden="true"
				className="icon-[solar--alt-arrow-right-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground"
			/>
		</button>
	);
}
