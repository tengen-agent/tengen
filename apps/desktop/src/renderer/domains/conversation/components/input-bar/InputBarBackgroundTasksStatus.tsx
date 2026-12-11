import { useThemeComponent } from "@tengen-agent/theme-sdk";
import { BackgroundTasksStatusBarView } from "@tengen-agent/theme-ui/chat/BackgroundTasksStatusBarView";
import { useTranslation } from "react-i18next";
import type { InputBarBackgroundTasksModel } from "./types";

/** Desktop 适配层：给后台任务纯视图注入 i18n 文案。 */
export function InputBarBackgroundTasksStatus({
	backgroundTasks,
	className,
}: {
	readonly backgroundTasks: InputBarBackgroundTasksModel;
	readonly className?: string;
}): JSX.Element {
	const { t } = useTranslation("chat");
	const ThemedBackgroundTasksStatusBar = useThemeComponent(
		"chat.backgroundTasksStatusBar",
		BackgroundTasksStatusBarView,
	);
	const total = backgroundTasks.items.length;
	const { activeCount, failedCount, finishedCount } = backgroundTasks;

	const triggerSummary =
		activeCount > 0
			? t("inputBar.backgroundTasks.summaryRunning", { count: activeCount })
			: failedCount > 0
				? t("inputBar.backgroundTasks.summaryFailed", { count: failedCount })
				: t("inputBar.backgroundTasks.summaryFinished", { count: total });

	const triggerTooltip =
		activeCount > 0
			? t("inputBar.backgroundTasks.tooltipRunning", { active: activeCount, total })
			: t("inputBar.backgroundTasks.tooltipFinished", { total });

	const panelSummary =
		activeCount > 0
			? t("inputBar.backgroundTasks.panelSummaryRunning", { active: activeCount, total })
			: t("inputBar.backgroundTasks.panelSummaryAll", { total });

	return (
		<ThemedBackgroundTasksStatusBar
			items={backgroundTasks.items}
			activeCount={activeCount}
			failedCount={failedCount}
			onSelectTask={backgroundTasks.onSelectTask}
			onStopTask={backgroundTasks.onStopTask}
			onClearFinished={backgroundTasks.onClearFinished}
			onOpenChange={backgroundTasks.onOpenChange}
			className={className}
			labels={{
				trigger: t("inputBar.backgroundTasks.trigger"),
				triggerSummary,
				triggerTooltip,
				panelTitle: t("inputBar.backgroundTasks.panelTitle"),
				panelSummary,
				clearFinished: finishedCount > 0 ? t("inputBar.backgroundTasks.clearFinished") : null,
				stop: t("inputBar.backgroundTasks.stop"),
			}}
		/>
	);
}
