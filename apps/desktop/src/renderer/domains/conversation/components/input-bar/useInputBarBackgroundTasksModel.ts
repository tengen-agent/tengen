import {
	type BackgroundWorkKind,
	backgroundWorkItemKey,
	bashWorkStatusMeta,
	clearFinishedBackgroundWork,
	collectScopedBackgroundWork,
	formatBackgroundWorkDuration,
	isBashTaskActive,
	isMcpTaskActive,
	isMcpTaskFinished,
	mcpTaskWorkStatusMeta,
	stopBackgroundWork,
	subagentWorkStatusMeta,
} from "@shared/lib/background-work";
import { subagentObjective } from "@shared/lib/subagent-presentation";
import {
	backgroundTasksBySessionAtom,
	focusedBackgroundTaskAtom,
	isSubagentActive,
	mcpTasksBySessionAtom,
	subagentsBySessionAtom,
} from "@shared/store/atoms";
import type { BackgroundTasksStatusItem } from "@tengen-agent/theme-ui/chat";
import { useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenActivityTab } from "../../hooks/useOpenActivityTab";
import type { InputBarBackgroundTasksModel } from "./types";

function firstLine(text: string): string {
	return text.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

/**
 * 输入栏右上角后台任务模型：聚合 bash / 非工作流 subagent / MCP 任务，
 * 展开简易列表时不打开侧边栏，点击具体任务才打开活动面板并聚焦到对应卡片。
 */
export function useInputBarBackgroundTasksModel(
	runtimeIds: readonly string[],
	activityWorkspaceId: string | undefined,
): InputBarBackgroundTasksModel | null {
	const { t } = useTranslation("chat");
	const tasksMap = useAtomValue(backgroundTasksBySessionAtom);
	const subagentsMap = useAtomValue(subagentsBySessionAtom);
	const mcpTasksMap = useAtomValue(mcpTasksBySessionAtom);
	const setFocusedTask = useSetAtom(focusedBackgroundTaskAtom);
	const openActivityTab = useOpenActivityTab(activityWorkspaceId);
	const focusNonceRef = useRef(0);
	const [popoverOpen, setPopoverOpen] = useState(false);

	const snapshot = useMemo(
		() => collectScopedBackgroundWork(runtimeIds, tasksMap, subagentsMap, mcpTasksMap),
		[runtimeIds, tasksMap, subagentsMap, mcpTasksMap],
	);

	// 仅在弹层展开且存在活跃任务时每秒刷新耗时，收起态零计时器开销。
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!popoverOpen || snapshot.activeCount === 0) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [popoverOpen, snapshot.activeCount]);

	const onSelectTask = useCallback(
		(id: string, kind: BackgroundWorkKind) => {
			if (!activityWorkspaceId) return;
			focusNonceRef.current += 1;
			setFocusedTask({ key: backgroundWorkItemKey(kind, id), nonce: focusNonceRef.current });
			openActivityTab("background-tasks");
		},
		[activityWorkspaceId, openActivityTab, setFocusedTask],
	);

	const onStopTask = useCallback(
		(id: string, kind: BackgroundWorkKind) => {
			stopBackgroundWork(id, kind, snapshot.runtimeIdByKey);
		},
		[snapshot.runtimeIdByKey],
	);

	const onClearFinished = useCallback(() => {
		clearFinishedBackgroundWork(runtimeIds);
	}, [runtimeIds]);

	const items = useMemo<BackgroundTasksStatusItem[]>(() => {
		if (snapshot.totalCount === 0) return [];
		const rows: Array<{
			readonly active: boolean;
			readonly sortAt: number;
			readonly item: BackgroundTasksStatusItem;
		}> = [];

		for (const { item: task } of snapshot.bashRows) {
			const detached = task.kind === "detached-process";
			const meta = bashWorkStatusMeta(task.status, t, detached);
			const active = isBashTaskActive(task.status);
			rows.push({
				active,
				sortAt: task.startedAt,
				item: {
					kind: "bash",
					id: task.id,
					title: firstLine(task.command) || task.id,
					titleIsCode: true,
					kindLabel: detached ? t("activityPanel.backgroundTasks.detachedBadge") : "bash",
					statusLabel: meta.label,
					statusIcon: meta.icon,
					statusClassName: meta.className,
					durationLabel: formatBackgroundWorkDuration(task.startedAt, task.endedAt, now, t),
					active,
					failed: task.status === "failed",
				},
			});
		}

		for (const { item: agent } of snapshot.subagentRows) {
			const meta = subagentWorkStatusMeta(agent.status, t);
			const active = isSubagentActive(agent.status);
			const objective = firstLine(subagentObjective(agent.task));
			rows.push({
				active,
				sortAt: agent.startedAt,
				item: {
					kind: "subagent",
					id: agent.id,
					title: agent.taskName.trim() || objective || agent.id,
					kindLabel: agent.agentType,
					statusLabel: meta.label,
					statusIcon: meta.icon,
					statusClassName: meta.className,
					durationLabel: formatBackgroundWorkDuration(agent.startedAt, agent.endedAt, now, t),
					active,
					failed: agent.status === "failed",
				},
			});
		}

		for (const { item: task } of snapshot.mcpRows) {
			const meta = mcpTaskWorkStatusMeta(task.status, t);
			const active = isMcpTaskActive(task.status);
			const startedAt = Date.parse(task.createdAt);
			const endedAt = isMcpTaskFinished(task.status) ? Date.parse(task.lastUpdatedAt) : undefined;
			rows.push({
				active,
				sortAt: Number.isFinite(startedAt) ? startedAt : 0,
				item: {
					kind: "mcp",
					id: task.id,
					title: `${task.serverName}: ${task.toolName}`,
					kindLabel: "MCP",
					statusLabel: meta.label,
					statusIcon: meta.icon,
					statusClassName: meta.className,
					durationLabel: formatBackgroundWorkDuration(
						Number.isFinite(startedAt) ? startedAt : now,
						endedAt !== undefined && Number.isFinite(endedAt) ? endedAt : undefined,
						now,
						t,
					),
					active,
					failed: task.status === "failed",
				},
			});
		}

		// 运行中任务置顶，同状态内按启动时间倒序。
		rows.sort((a, b) => {
			if (a.active !== b.active) return a.active ? -1 : 1;
			return b.sortAt - a.sortAt;
		});
		return rows.map((row) => row.item);
	}, [now, snapshot.bashRows, snapshot.mcpRows, snapshot.subagentRows, snapshot.totalCount, t]);

	return useMemo(() => {
		if (snapshot.totalCount === 0) return null;
		return {
			items,
			activeCount: snapshot.activeCount,
			failedCount: snapshot.failedCount,
			finishedCount: snapshot.finishedCount,
			onSelectTask,
			onStopTask,
			onClearFinished,
			onOpenChange: setPopoverOpen,
		};
	}, [
		items,
		onClearFinished,
		onSelectTask,
		onStopTask,
		snapshot.activeCount,
		snapshot.failedCount,
		snapshot.finishedCount,
		snapshot.totalCount,
	]);
}
