import type { DesktopMcpTask } from "@preload/api";
import { type BackgroundTask, getBackgroundTasksForSession } from "@shared/store/background-tasks-atoms";
import { getMcpTasksForSession } from "@shared/store/mcp-task-atoms";
import {
	getSubagentsForSession,
	isSubagentActive,
	isWorkflowTask,
	type SubagentTask,
} from "@shared/store/subagents-atoms";
import type { TFunction } from "i18next";

export type BackgroundWorkKind = "bash" | "subagent" | "mcp";

export interface ScopedBackgroundWorkRow<T> {
	readonly runtimeId: string;
	readonly item: T;
}

export interface BackgroundWorkStatusMeta {
	readonly icon: string;
	readonly label: string;
	readonly className: string;
}

export interface ScopedBackgroundWorkSnapshot {
	readonly bashRows: readonly ScopedBackgroundWorkRow<BackgroundTask>[];
	readonly subagentRows: readonly ScopedBackgroundWorkRow<SubagentTask>[];
	readonly mcpRows: readonly ScopedBackgroundWorkRow<DesktopMcpTask>[];
	readonly runtimeIdByKey: ReadonlyMap<string, string>;
	readonly activeCount: number;
	readonly failedCount: number;
	readonly finishedCount: number;
	readonly totalCount: number;
}

export function backgroundWorkItemKey(kind: BackgroundWorkKind, id: string): string {
	return `${kind}:${id}`;
}

export function isBashTaskActive(status: BackgroundTask["status"]): boolean {
	return status === "running";
}

export function isMcpTaskActive(status: DesktopMcpTask["status"]): boolean {
	return status === "working" || status === "input_required";
}

export function isMcpTaskFinished(status: DesktopMcpTask["status"]): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

/** 统一聚合一个工作空间下所有 runtime 的后台工作（bash / 非工作流 subagent / MCP task）。 */
export function collectScopedBackgroundWork(
	runtimeIds: readonly string[],
	tasksMap: Map<string, BackgroundTask[]>,
	subagentsMap: Map<string, SubagentTask[]>,
	mcpTasksMap: Map<string, DesktopMcpTask[]>,
): ScopedBackgroundWorkSnapshot {
	const bashRows: ScopedBackgroundWorkRow<BackgroundTask>[] = [];
	const subagentRows: ScopedBackgroundWorkRow<SubagentTask>[] = [];
	const mcpRows: ScopedBackgroundWorkRow<DesktopMcpTask>[] = [];
	const runtimeIdByKey = new Map<string, string>();

	for (const runtimeId of runtimeIds) {
		for (const item of getBackgroundTasksForSession(tasksMap, runtimeId)) {
			bashRows.push({ runtimeId, item });
			runtimeIdByKey.set(backgroundWorkItemKey("bash", item.id), runtimeId);
		}
		for (const item of getSubagentsForSession(subagentsMap, runtimeId)) {
			if (isWorkflowTask(item)) continue;
			subagentRows.push({ runtimeId, item });
			runtimeIdByKey.set(backgroundWorkItemKey("subagent", item.id), runtimeId);
		}
		for (const item of getMcpTasksForSession(mcpTasksMap, runtimeId)) {
			mcpRows.push({ runtimeId, item });
			runtimeIdByKey.set(backgroundWorkItemKey("mcp", item.id), runtimeId);
		}
	}

	const activeBash = bashRows.filter((row) => isBashTaskActive(row.item.status)).length;
	const activeSub = subagentRows.filter((row) => isSubagentActive(row.item.status)).length;
	const activeMcp = mcpRows.filter((row) => isMcpTaskActive(row.item.status)).length;

	const failedBash = bashRows.filter((row) => row.item.status === "failed").length;
	const failedSub = subagentRows.filter((row) => row.item.status === "failed").length;
	const failedMcp = mcpRows.filter((row) => row.item.status === "failed").length;

	const finishedBash = bashRows.length - activeBash;
	const finishedSub = subagentRows.length - activeSub;
	const finishedMcp = mcpRows.filter((row) => isMcpTaskFinished(row.item.status)).length;

	return {
		bashRows,
		subagentRows,
		mcpRows,
		runtimeIdByKey,
		activeCount: activeBash + activeSub + activeMcp,
		failedCount: failedBash + failedSub + failedMcp,
		finishedCount: finishedBash + finishedSub + finishedMcp,
		totalCount: bashRows.length + subagentRows.length + mcpRows.length,
	};
}

export function formatBackgroundWorkDuration(
	startedAt: number,
	endedAt: number | undefined,
	now: number,
	t: TFunction<"chat">,
): string {
	const ms = Math.max(0, (endedAt ?? now) - startedAt);
	const sec = Math.floor(ms / 1000);
	if (sec < 60) return t("activityPanel.backgroundTasks.durationSec", { sec });
	const min = Math.floor(sec / 60);
	if (min < 60) return t("activityPanel.backgroundTasks.durationMin", { min, sec: sec % 60 });
	const hr = Math.floor(min / 60);
	return t("activityPanel.backgroundTasks.durationHour", { hr, min: min % 60 });
}

export function bashWorkStatusMeta(
	status: BackgroundTask["status"],
	t: TFunction<"chat">,
	detached = false,
): BackgroundWorkStatusMeta {
	switch (status) {
		case "running":
			return {
				icon: "icon-[solar--refresh-linear] animate-spin",
				label: t("activityPanel.backgroundTasks.statusRunning"),
				className: "text-emerald-400",
			};
		case "completed":
			return {
				icon: "icon-[solar--check-circle-linear]",
				label: detached
					? t("activityPanel.backgroundTasks.statusExited")
					: t("activityPanel.backgroundTasks.statusCompleted"),
				className: "text-emerald-400",
			};
		case "failed":
			return {
				icon: "icon-[solar--danger-circle-linear]",
				label: t("activityPanel.backgroundTasks.statusFailed"),
				className: "text-destructive",
			};
		case "killed":
			return {
				icon: "icon-[solar--stop-circle-linear]",
				label: t("activityPanel.backgroundTasks.statusKilled"),
				className: "text-muted-foreground",
			};
	}
}

export function subagentWorkStatusMeta(status: SubagentTask["status"], t: TFunction<"chat">): BackgroundWorkStatusMeta {
	switch (status) {
		case "queued":
		case "pending":
			return {
				icon: "icon-[solar--clock-circle-linear]",
				label: t("activityPanel.backgroundTasks.subagentStatusPending"),
				className: "text-muted-foreground",
			};
		case "running":
			return {
				icon: "icon-[solar--refresh-linear] animate-spin",
				label: t("activityPanel.backgroundTasks.statusRunning"),
				className: "text-emerald-400",
			};
		case "completed":
			return {
				icon: "icon-[solar--check-circle-linear]",
				label: t("activityPanel.backgroundTasks.statusCompleted"),
				className: "text-emerald-400",
			};
		case "failed":
			return {
				icon: "icon-[solar--danger-circle-linear]",
				label: t("activityPanel.backgroundTasks.statusFailed"),
				className: "text-destructive",
			};
		case "interrupted":
			return {
				icon: "icon-[solar--stop-circle-linear]",
				label: t("activityPanel.backgroundTasks.subagentStatusInterrupted"),
				className: "text-muted-foreground",
			};
	}
}

export function mcpTaskWorkStatusMeta(
	status: DesktopMcpTask["status"],
	t: TFunction<"chat">,
): BackgroundWorkStatusMeta {
	switch (status) {
		case "working":
			return {
				icon: "icon-[solar--refresh-linear] animate-spin",
				label: t("activityPanel.mcpTasks.statusWorking"),
				className: "text-emerald-400",
			};
		case "input_required":
			return {
				icon: "icon-[solar--question-circle-linear]",
				label: t("activityPanel.mcpTasks.statusInputRequired"),
				className: "text-amber-400",
			};
		case "completed":
			return {
				icon: "icon-[solar--check-circle-linear]",
				label: t("activityPanel.backgroundTasks.statusCompleted"),
				className: "text-emerald-400",
			};
		case "failed":
			return {
				icon: "icon-[solar--danger-circle-linear]",
				label: t("activityPanel.backgroundTasks.statusFailed"),
				className: "text-destructive",
			};
		case "cancelled":
			return {
				icon: "icon-[solar--stop-circle-linear]",
				label: t("activityPanel.mcpTasks.statusCancelled"),
				className: "text-muted-foreground",
			};
	}
}

export function stopBackgroundWork(
	id: string,
	kind: BackgroundWorkKind,
	runtimeIdByKey: ReadonlyMap<string, string>,
): void {
	if (kind === "mcp") {
		void window.tengen.session.cancelMcpTask(id);
		return;
	}
	const runtimeId = runtimeIdByKey.get(backgroundWorkItemKey(kind, id));
	if (!runtimeId) return;
	if (kind === "bash") {
		void window.tengen.session.killBackgroundTask(runtimeId, id);
	} else {
		void window.tengen.session.interruptSubagent?.(runtimeId, id);
	}
}

export function clearFinishedBackgroundWork(runtimeIds: readonly string[]): void {
	for (const runtimeId of runtimeIds) {
		void window.tengen.session.clearFinishedBackgroundTasks(runtimeId);
		void window.tengen.session.clearFinishedMcpTasks(runtimeId);
	}
}
