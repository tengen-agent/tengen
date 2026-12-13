import { bashWorkStatusMeta, formatBackgroundWorkDuration } from "@shared/lib/background-work";
import type { BackgroundTask } from "@shared/store/background-tasks-atoms";
import type { BackgroundWorkViewItem } from "@tengen-agent/theme-ui/activity";
import type { TFunction } from "i18next";

export const formatDuration = formatBackgroundWorkDuration;

export function toBashItem(task: BackgroundTask, now: number, t: TFunction<"chat">): BackgroundWorkViewItem {
	const detached = task.kind === "detached-process";
	const meta = bashWorkStatusMeta(task.status, t, detached);
	return {
		kind: "bash",
		id: task.id,
		command: task.command,
		status: task.status,
		tail: task.tail,
		exitCode: task.exitCode,
		statusIcon: meta.icon,
		statusLabel: meta.label,
		statusClassName: meta.className,
		durationLabel: formatDuration(task.startedAt, task.endedAt, now, t),
		...(detached
			? {
					badgeLabel: t("activityPanel.backgroundTasks.detachedBadge"),
					badgeTitle: t("activityPanel.backgroundTasks.detachedHint", {
						processGroupId: task.processGroupId ?? "?",
					}),
				}
			: {}),
	};
}
