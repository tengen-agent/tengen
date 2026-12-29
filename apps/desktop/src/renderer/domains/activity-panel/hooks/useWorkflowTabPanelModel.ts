import { useSubagentClock } from "@shared/hooks/useSubagentClock";
import {
	subagentErrorPresentation,
	subagentIdentity,
	subagentMetrics,
	subagentName,
	subagentObjective,
	subagentUsageLabel,
} from "@shared/lib/subagent-presentation";
import { workflowStatusMeta } from "@shared/lib/workflow-status";
import {
	getSubagentsForSession,
	isSubagentActive,
	selectedSubagentByWorkspaceAtom,
	subagentKey,
	subagentsBySessionAtom,
	viewedSubagentFailuresAtom,
} from "@shared/store/atoms";
import type { WorkflowSwitcherItem } from "@tengen-agent/theme-ui/activity";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useActivityTabActivation } from "../registry/activation-context";
import { useActivityWorkspace } from "../registry/context";
import { collectRuntimeScoped } from "../services/runtime-scope";
import { useSubagentTranscript } from "./useSubagentTranscript";

export function useWorkflowTabPanelModel() {
	const { t } = useTranslation("chat");
	const { id: workspaceId, runtimeIds } = useActivityWorkspace();
	const subagents = useAtomValue(subagentsBySessionAtom);
	const [selections, setSelections] = useAtom(selectedSubagentByWorkspaceAtom);
	const selectedId = selections.get(workspaceId);
	const [stopError, setStopError] = useState<string>();
	const markFailure = useSetAtom(viewedSubagentFailuresAtom);
	const scoped = useMemo(
		() =>
			collectRuntimeScoped(runtimeIds, (id) => getSubagentsForSession(subagents, id)).map((row) => ({
				...row,
				key: subagentKey(row.runtimeId, row.item.id),
			})),
		[runtimeIds, subagents],
	);
	const active = scoped.find((row) => isSubagentActive(row.item.status));
	const visible = useActivityTabActivation();
	const now = useSubagentClock(visible && Boolean(active));
	const current = scoped.find((row) => row.key === selectedId) ?? active ?? scoped[0];
	const selected = current?.item;
	const transcript = useSubagentTranscript(visible ? selected?.sessionFile : undefined);

	// 自动选中的任务也要固定，结束后不应突然跳到另一个执行记录。
	useEffect(() => {
		if (visible && current && current.key !== selectedId) {
			setSelections((previous) => new Map(previous).set(workspaceId, current.key));
		}
	}, [visible, current, selectedId, setSelections, workspaceId]);

	useEffect(() => {
		if (!visible || current?.item.status !== "failed") return;
		markFailure((previous) =>
			previous.get(current.key) === current.item.generation
				? previous
				: new Map(previous).set(current.key, current.item.generation),
		);
	}, [visible, current, markFailure]);

	const items: WorkflowSwitcherItem[] = scoped.map(({ key, item: task }) => {
		const meta = workflowStatusMeta(task.status, t);
		const error = subagentErrorPresentation(task, t);
		const { role } = subagentIdentity(task, t);
		const metrics = subagentMetrics(task, now, t);
		return {
			id: key,
			name: subagentName(task),
			role: [role, task.modelKey, task.thinkingLevel].filter(Boolean).join(" · "),
			durationLabel: metrics.duration,
			progressLabel: [metrics.progress, metrics.rounds, metrics.queued, metrics.queue].filter(Boolean).join(" · "),
			statusLabel:
				task.retryAttempt === undefined ? meta.label : t("subagentCard.retrying", { attempt: task.retryAttempt }),
			statusIcon: meta.icon,
			statusClassName: meta.className,
			objective: subagentObjective(task.task),
			usageLabel: subagentUsageLabel(task.usage, t),
			errorLabel: error?.label,
			errorDetail: error?.detail,
			selected: key === current?.key,
			active: isSubagentActive(task.status),
		};
	});

	async function onStop(key: string) {
		const row = scoped.find((candidate) => candidate.key === key);
		if (!row || !isSubagentActive(row.item.status)) return;
		setStopError(undefined);
		try {
			const stopped = await window.tengen.session.interruptSubagent?.(row.runtimeId, row.item.id);
			if (!stopped) setStopError(key);
		} catch {
			setStopError(key);
		}
	}
	return {
		items,
		selected,
		selectedRuntimeId: current?.runtimeId,
		transcript,
		stopFailed: selected && isSubagentActive(selected.status) && stopError === current.key,
		onSelect: (key: string) => setSelections((previous) => new Map(previous).set(workspaceId, key)),
		onStop,
	};
}
