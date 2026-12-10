import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
	ExecutionModeOptionModel,
	ExecutionModeSelectorViewProps,
} from "../components/execution-mode-selector/types";
import type { GoalModeModel } from "./useGoalModeModel";
import type { PlanModeModel } from "./usePlanModeModel";

export type ConversationMode = "agent" | "plan" | "goal";

const MODE_OPTIONS: ReadonlyArray<{
	readonly mode: ConversationMode;
	readonly icon: string;
}> = [
	{ mode: "agent", icon: "icon-[solar--chat-round-line-linear]" },
	{ mode: "plan", icon: "icon-[solar--checklist-minimalistic-linear]" },
	{ mode: "goal", icon: "icon-[solar--target-linear]" },
];

export interface ConversationModeSelectorBinding {
	readonly planMode: PlanModeModel;
	readonly goalMode: GoalModeModel;
	readonly disabled?: boolean;
}

/**
 * 输入栏左下角的对话模式下拉选择器模型：将常规智能体模式、计划模式与目标模式
 * 收敛为三选一互斥视图，与 `Shift+Tab` 等既有快捷键共用同一份底层状态。
 */
export function useConversationModeSelectorModel({
	planMode,
	goalMode,
	disabled = false,
}: ConversationModeSelectorBinding): ExecutionModeSelectorViewProps {
	const { t } = useTranslation("chat");
	const [open, setOpen] = useState(false);

	const activeMode: ConversationMode = goalMode.composing ? "goal" : planMode.active ? "plan" : "agent";

	const options = useMemo<ExecutionModeOptionModel[]>(
		() =>
			MODE_OPTIONS.map((option) => {
				if (option.mode === "agent") {
					return {
						...option,
						label: t("conversationModeSelector.agent.label"),
						title: t("conversationModeSelector.agent.title"),
						disabled: false,
						selected: activeMode === "agent",
					};
				}
				if (option.mode === "plan") {
					return {
						...option,
						label: t("conversationModeSelector.plan.label"),
						title: t("conversationModeSelector.plan.title"),
						disabled: false,
						selected: activeMode === "plan",
					};
				}
				const goalDisabled = !goalMode.canCompose || goalMode.busy;
				return {
					...option,
					label: t("conversationModeSelector.goal.label"),
					title: goalMode.canCompose
						? t("conversationModeSelector.goal.title")
						: t("conversationModeSelector.goal.unavailable"),
					disabled: goalDisabled,
					selected: activeMode === "goal",
				};
			}),
		[activeMode, goalMode.busy, goalMode.canCompose, t],
	);

	const selectedOption = options.find((option) => option.mode === activeMode) ?? options[0];

	const handleSelect = useCallback(
		(next: string) => {
			if (disabled) return;
			const nextMode = next as ConversationMode;
			if (nextMode === activeMode) return;
			if (nextMode === "agent") {
				if (goalMode.composing) goalMode.setComposing(false);
				if (planMode.active) void planMode.setActive(false);
				return;
			}
			if (nextMode === "plan") {
				if (goalMode.composing) goalMode.setComposing(false);
				if (!planMode.active) void planMode.setActive(true);
				return;
			}
			if (nextMode === "goal") {
				if (!goalMode.canCompose || goalMode.busy) return;
				if (planMode.active) void planMode.setActive(false);
				goalMode.setComposing(true);
			}
		},
		[activeMode, disabled, goalMode, planMode],
	);

	return useMemo<ExecutionModeSelectorViewProps>(
		() => ({
			open,
			disabled,
			selectedOption,
			options,
			classNames:
				activeMode !== "agent"
					? {
							trigger: "bg-primary/10 text-primary hover:bg-primary/15",
						}
					: undefined,
			onOpenChange: setOpen,
			onSelect: handleSelect,
		}),
		[activeMode, disabled, handleSelect, open, options, selectedOption],
	);
}
