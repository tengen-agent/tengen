import type { DesktopMcpTask } from "@preload/api";
import {
	type BackgroundWorkKind,
	clearFinishedBackgroundWork,
	collectScopedBackgroundWork,
	formatBackgroundWorkDuration,
	isMcpTaskFinished,
	mcpTaskWorkStatusMeta,
	stopBackgroundWork,
	subagentWorkStatusMeta,
} from "@shared/lib/background-work";
import { subagentErrorPresentation, subagentObjective, subagentUsageLabel } from "@shared/lib/subagent-presentation";
import {
	backgroundTasksBySessionAtom,
	focusedBackgroundTaskAtom,
	mcpTasksBySessionAtom,
	type SubagentTask,
	subagentsBySessionAtom,
} from "@shared/store/atoms";
import type { BackgroundWorkViewItem } from "@tengen-agent/theme-ui/activity";
import type { TFunction } from "i18next";
import { useAtomValue } from "jotai";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useActivityRuntimeIds } from "../registry/context";
import { toBashItem } from "../services/background-task-items";

function toSubagentItem(agent: SubagentTask, now: number, t: TFunction<"chat">): BackgroundWorkViewItem {
	const meta = subagentWorkStatusMeta(agent.status, t);
	const error = subagentErrorPresentation(agent.errorMessage, t);
	return {
		kind: "subagent",
		id: agent.id,
		agentType: agent.agentType,
		taskName: agent.taskName,
		path: agent.path,
		status: agent.status,
		taskPreview: subagentObjective(agent.task),
		finalText: agent.finalText,
		errorLabel: error?.label,
		errorDetail: error?.detail,
		progressLabel:
			agent.todoProgress && agent.todoProgress.total > 0
				? `${agent.todoProgress.done}/${agent.todoProgress.total}`
				: undefined,
		usageLabel: subagentUsageLabel(agent.usage, t),
		statusIcon: meta.icon,
		statusLabel: meta.label,
		statusClassName: meta.className,
		durationLabel: formatBackgroundWorkDuration(agent.startedAt, agent.endedAt, now, t),
	};
}

function toMcpTaskItem(task: DesktopMcpTask, now: number, t: TFunction<"chat">): BackgroundWorkViewItem {
	const meta = mcpTaskWorkStatusMeta(task.status, t);
	return {
		kind: "mcp",
		id: task.id,
		serverName: task.serverName,
		toolName: task.toolName,
		status: task.status,
		statusMessage: task.statusMessage,
		statusIcon: meta.icon,
		statusLabel: meta.label,
		statusClassName: meta.className,
		durationLabel: formatBackgroundWorkDuration(Date.parse(task.createdAt), terminalTimestamp(task), now, t),
	};
}

function terminalTimestamp(task: DesktopMcpTask): number | undefined {
	return isMcpTaskFinished(task.status) ? Date.parse(task.lastUpdatedAt) : undefined;
}

export interface BackgroundTasksTabPanelModel {
	items: BackgroundWorkViewItem[];
	emptyLabel: string;
	clearFinishedLabel: string | null;
	onClearFinished: () => void;
	stopLabel: string;
	onStop: (id: string, kind: BackgroundWorkKind) => void;
	focusedItemKey: string | null;
	focusNonce: number | undefined;
}

export function useBackgroundTasksTabPanelModel(): BackgroundTasksTabPanelModel {
	const { t } = useTranslation("chat");
	const tasksMap = useAtomValue(backgroundTasksBySessionAtom);
	const subagentsMap = useAtomValue(subagentsBySessionAtom);
	const mcpTasksMap = useAtomValue(mcpTasksBySessionAtom);
	const focusRequest = useAtomValue(focusedBackgroundTaskAtom);
	const runtimeIds = useActivityRuntimeIds();

	const snapshot = useMemo(
		() => collectScopedBackgroundWork(runtimeIds, tasksMap, subagentsMap, mcpTasksMap),
		[runtimeIds, tasksMap, subagentsMap, mcpTasksMap],
	);

	const hasRunning = snapshot.activeCount > 0;
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!hasRunning) return;
		const id = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(id);
	}, [hasRunning]);

	const handleClearFinished = useCallback(() => {
		clearFinishedBackgroundWork(runtimeIds);
	}, [runtimeIds]);

	const handleStop = useCallback(
		(id: string, kind: BackgroundWorkKind) => {
			stopBackgroundWork(id, kind, snapshot.runtimeIdByKey);
		},
		[snapshot.runtimeIdByKey],
	);

	const items = useMemo(() => {
		const bashItems = snapshot.bashRows.map(({ item: task }) => ({
			sortAt: task.startedAt,
			item: toBashItem(task, now, t),
		}));
		const subItems = snapshot.subagentRows.map(({ item: agent }) => ({
			sortAt: agent.startedAt,
			item: toSubagentItem(agent, now, t),
		}));
		const mcpItems = snapshot.mcpRows.map(({ item: task }) => ({
			sortAt: Date.parse(task.createdAt),
			item: toMcpTaskItem(task, now, t),
		}));
		return [...bashItems, ...subItems, ...mcpItems].sort((a, b) => b.sortAt - a.sortAt).map((row) => row.item);
	}, [snapshot.bashRows, snapshot.subagentRows, snapshot.mcpRows, now, t]);

	return {
		items,
		emptyLabel: t("activityPanel.backgroundTasks.empty"),
		clearFinishedLabel:
			snapshot.finishedCount > 0
				? t("activityPanel.backgroundTasks.clearFinished", { count: snapshot.finishedCount })
				: null,
		onClearFinished: handleClearFinished,
		stopLabel: t("activityPanel.backgroundTasks.stop"),
		onStop: handleStop,
		focusedItemKey: focusRequest?.key ?? null,
		focusNonce: focusRequest?.nonce,
	};
}
