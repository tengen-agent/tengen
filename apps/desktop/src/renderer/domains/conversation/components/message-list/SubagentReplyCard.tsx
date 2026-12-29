import {
	subagentErrorPresentation,
	subagentIdentity,
	subagentMetrics,
	subagentName,
} from "@shared/lib/subagent-presentation";
import { workflowStatusMeta } from "@shared/lib/workflow-status";
import type { SubagentTask } from "@shared/store/atoms";
import { useTranslation } from "react-i18next";
import { SubagentResumeButton } from "../SubagentResumeButton";

interface SubagentReplyCardProps {
	runtimeId: string;
	task: SubagentTask;
	now: number;
	onOpen: () => void;
}

export function SubagentReplyCard({ runtimeId, task, now, onOpen }: SubagentReplyCardProps) {
	const { t } = useTranslation("chat");
	const name = subagentName(task);
	const { role, model } = subagentIdentity(task, t);
	const status = workflowStatusMeta(task.status, t);
	const statusLabel = task.retryAttempt === undefined ? status.label : t("subagentCard.retrying", { attempt: task.retryAttempt });
	const { progress, duration, queue, rounds, queued } = subagentMetrics(task, now, t);
	const error = subagentErrorPresentation(task, t);
	const preview =
		task.status === "completed" && task.resultCount === undefined ? task.finalText?.trim().slice(0, 200) : undefined;
	const metrics = [progress, rounds, queued, queue].filter(Boolean);
	return (
		<div className="min-w-0 rounded-xl border border-border/50 bg-card/50 transition-colors duration-200 hover:border-primary/40 hover:bg-card/60">
			<button
				type="button"
				onClick={onOpen}
				aria-label={t("subagentCard.openPanel", {
					name: [role, name, model, statusLabel, ...metrics, error?.label, error?.detail].filter(Boolean).join(" · "),
				})}
				className="flex w-full min-w-0 items-start gap-2 rounded-xl px-3 py-2.5 text-left focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<span aria-hidden="true" className="relative grid size-7 shrink-0 place-items-center rounded-full bg-muted">
					<span className="icon-[solar--bot-linear] size-4 text-muted-foreground" />
					<span
						className={`absolute -bottom-0.5 -right-0.5 grid size-3.5 place-items-center rounded-full bg-card ${status.className}`}
					>
						<span className={`size-3.5 motion-reduce:animate-none ${status.icon}`} />
					</span>
				</span>
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[11px] tabular-nums text-muted-foreground">
						<span className="mr-auto min-w-0 truncate text-[13px] font-medium text-foreground" title={role}>
							{role}
						</span>
						{model && (
							<span className="min-w-0 truncate font-mono" title={task.modelKey}>
								{model}
							</span>
						)}
						<span className={status.className}>{statusLabel}</span>
						{duration && <span>{duration}</span>}
					</span>
					<span className="line-clamp-2 text-[12px] [overflow-wrap:anywhere]" title={name}>
						{name}
					</span>
					{metrics.length > 0 && (
						<span className="flex flex-wrap gap-x-3 text-[11px] tabular-nums text-muted-foreground">
							{metrics.map((metric) => (
								<span key={metric}>{metric}</span>
							))}
						</span>
					)}
					{error && (
						<span className="line-clamp-2 text-[12px] text-destructive [overflow-wrap:anywhere]" title={error.detail}>
							<span className="font-medium">{error.label}</span> · {error.detail}
						</span>
					)}
					{preview && <span className="truncate text-[12px] text-muted-foreground">{preview}</span>}
				</span>
			</button>
			{error && <SubagentResumeButton runtimeId={runtimeId} task={task} />}
		</div>
	);
}
