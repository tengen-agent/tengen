import { collectScopedBackgroundWork } from "@shared/lib/background-work";
import { backgroundTasksBySessionAtom, mcpTasksBySessionAtom, subagentsBySessionAtom } from "@shared/store/atoms";
import { useAtomValue } from "jotai";
import { lazy, useMemo } from "react";
import { useTranslation } from "react-i18next";

import { useActivityRuntimeIds } from "../registry/context";
import type { ActivityTabDefinition } from "../registry/types";

const BackgroundTasksTabPanel = lazy(() =>
	import("../components/BackgroundTasksTabPanel").then((module) => ({ default: module.BackgroundTasksTabPanel })),
);

function BackgroundTasksActivityTab(): JSX.Element {
	return <BackgroundTasksTabPanel />;
}

export const backgroundTasksTabDefinition: ActivityTabDefinition = {
	id: "background-tasks",
	order: 30,
	removable: true,
	source: "builtin",
	useMeta: () => {
		const { t } = useTranslation("chat");
		const runtimeIds = useActivityRuntimeIds();
		const backgroundTasksMap = useAtomValue(backgroundTasksBySessionAtom);
		const subagentsMap = useAtomValue(subagentsBySessionAtom);
		const mcpTasksMap = useAtomValue(mcpTasksBySessionAtom);
		const snapshot = useMemo(
			() => collectScopedBackgroundWork(runtimeIds, backgroundTasksMap, subagentsMap, mcpTasksMap),
			[runtimeIds, backgroundTasksMap, subagentsMap, mcpTasksMap],
		);
		if (snapshot.totalCount === 0) return null;
		return {
			label: t("activityPanel.tabs.backgroundTasks"),
			icon: "icon-[mdi--console-line]",
			badge: snapshot.activeCount || undefined,
		};
	},
	component: BackgroundTasksActivityTab,
};
