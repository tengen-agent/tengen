import { useSubagentClock } from "@shared/hooks/useSubagentClock";
import { formatBackgroundWorkDuration } from "@shared/lib/background-work";
import { subagentName, subagentSummary } from "@shared/lib/subagent-presentation";
import { workflowStatusMeta } from "@shared/lib/workflow-status";
import {
	getSubagentsForSession,
	isSubagentActive,
	subagentKey,
	subagentsBySessionAtom,
	viewedSubagentFailuresAtom,
} from "@shared/store/atoms";
import type { ActivityWorkspace } from "@shared/workspace/activity-workspace";
import { useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { useOpenSubagentPanel } from "../hooks/useOpenSubagentPanel";

export function WorkflowFooterItems({ workspace }: { workspace: ActivityWorkspace }) {
	const { t } = useTranslation("chat");
	const subagents = useAtomValue(subagentsBySessionAtom);
	const viewed = useAtomValue(viewedSubagentFailuresAtom);
	const open = useOpenSubagentPanel(workspace.id);
	const runtimeId = workspace.runtimeIds[0];
	const tasks = getSubagentsForSession(subagents, runtimeId);
	const failed = tasks.find(
		(task) => task.status === "failed" && viewed.get(subagentKey(runtimeId, task.id)) !== task.generation,
	);
	const target = failed ?? tasks.find((task) => isSubagentActive(task.status));
	const now = useSubagentClock(tasks.length === 1 && target?.status === "running");
	if (!runtimeId || !target) return null;
	const meta = workflowStatusMeta(target.status, t);
	const label = tasks.length === 1 ? subagentName(target) : t("activityPanel.tabs.workflow");
	const summary = tasks.length === 1 ? meta.label : subagentSummary(tasks, t);
	return (
		<div className="mx-auto w-full max-w-(--conversation-content-width) shrink-0 px-5 py-1">
			<button
				type="button"
				onClick={() => open(runtimeId, target.id)}
				className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] text-muted-foreground transition-colors duration-200 hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring"
			>
				<span aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 ${meta.icon} ${meta.className}`} />
				<span className="truncate text-foreground">{label}</span>
				<span className={failed ? "shrink-0 text-destructive" : "shrink-0"}>{summary}</span>
				{tasks.length === 1 && target.status === "running" && (
					<span className="shrink-0 tabular-nums">
						{formatBackgroundWorkDuration(target.startedAt, target.endedAt, now, t)}
					</span>
				)}
				<span aria-hidden="true" className="icon-[solar--alt-arrow-right-linear] ml-auto h-3.5 w-3.5 shrink-0" />
			</button>
		</div>
	);
}
