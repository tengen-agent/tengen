import type { SubagentTask } from "@shared/store/atoms";
import type { TFunction } from "i18next";
import { formatBackgroundWorkDuration } from "./background-work";
import { workflowProgressLabel } from "./workflow-status";

export interface SubagentErrorPresentation {
	readonly label: string;
	readonly detail: string;
}

export function subagentObjective(task: string): string {
	const match = task.match(/<objective>\s*([\s\S]*?)\s*<\/objective>/u);
	return (match?.[1] ?? task).trim();
}

export function subagentName(task: SubagentTask): string {
	return task.title?.trim() || subagentObjective(task.task).split(/\r?\n/u, 1)[0] || task.taskName;
}

export function subagentIdentity(task: SubagentTask, t: TFunction<"chat">) {
	const role = [task.typeLabel?.trim() || task.agentType, task.alias?.trim()].filter(Boolean).join(" · ");
	const key = task.modelKey?.trim();
	const model = key ? [key.slice(key.indexOf("/") + 1), task.thinkingLevel].filter(Boolean).join(" · ") : "";
	const planned = task.status === "queued" || task.status === "pending";
	return { role, model: model && planned ? t("subagentCard.planned", { model }) : model };
}

/** 单项使用本轮执行起点，旧记录无起点时保持原耗时口径。 */
export function subagentMetrics(task: SubagentTask, now: number, t: TFunction<"chat">) {
	const start = task.executionStartedAt;
	const waiting = task.status === "queued";
	// startedAt 是首次受理时间。续做没有独立入队时间时，不把前几轮的执行时间误算成排队。
	const initial = task.generation === 0 || (task.endedAt !== undefined && task.generation === 1);
	const waitUntil = initial ? (waiting ? now : start) : undefined;
	const progress = workflowProgressLabel(task);
	return {
		duration:
			!waiting && (task.status === "running" || task.endedAt !== undefined)
				? formatBackgroundWorkDuration(start ?? task.startedAt, task.endedAt, now, t)
				: "",
		queue:
			waitUntil !== undefined && waitUntil - task.startedAt >= 1000
				? t("subagentCard.queueTime", { duration: formatBackgroundWorkDuration(task.startedAt, waitUntil, now, t) })
				: "",
		progress: progress ? t("subagentCard.progress", { progress, interpolation: { escapeValue: false } }) : "",
		rounds: task.resultCount ? t("subagentCard.rounds", { count: task.resultCount }) : "",
		queued: task.queuedCount ? t("subagentCard.queued", { count: task.queuedCount }) : "",
	};
}

export function subagentSummary(tasks: readonly SubagentTask[], t: TFunction<"chat">): string {
	const done = tasks.filter((task) => task.status === "completed").length;
	const failed = tasks.filter((task) => task.status === "failed").length;
	const interrupted = tasks.filter((task) => task.status === "interrupted").length;
	const active = tasks.length - done - failed - interrupted;
	return [
		active && t("subagentCard.active", { count: active }),
		failed && t("subagentCard.failed", { count: failed }),
		interrupted && t("subagentCard.interrupted", { count: interrupted }),
		done && t("subagentCard.done", { count: done }),
	]
		.filter(Boolean)
		.join(" · ");
}

export function subagentUsageLabel(usage: SubagentTask["usage"], t: TFunction<"chat">): string {
	if (!usage) return "";
	const tokens = usage.input + usage.output;
	if (tokens === 0 && usage.costTotal === 0) return "";
	return t("activityPanel.subagents.usage", {
		tokens: compactNumber(tokens),
		cost: usage.costTotal.toLocaleString(undefined, {
			style: "currency",
			currency: "USD",
			minimumFractionDigits: usage.costTotal < 0.01 ? 3 : 2,
			maximumFractionDigits: usage.costTotal < 0.01 ? 3 : 2,
		}),
	});
}

export function subagentErrorPresentation(
	errorMessage: string | undefined,
	t: TFunction<"chat">,
): SubagentErrorPresentation | undefined {
	if (!errorMessage?.trim()) return undefined;
	const normalized = errorMessage.toLowerCase();
	const label = normalized.match(/permission|denied|unauthorized|forbidden/u)
		? t("activityPanel.subagents.errorPermission")
		: normalized.match(/context|token|maximum length|too long/u)
			? t("activityPanel.subagents.errorContext")
			: normalized.match(/network|timeout|timed out|connection|unavailable/u)
				? t("activityPanel.subagents.errorConnection")
				: t("activityPanel.subagents.errorExecution");
	return { label, detail: clipText(errorMessage.trim(), 360) };
}

function compactNumber(value: number): string {
	return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function clipText(value: string, limit: number): string {
	return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}
