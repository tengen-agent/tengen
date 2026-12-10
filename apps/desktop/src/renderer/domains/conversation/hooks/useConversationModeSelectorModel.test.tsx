// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoalModeModel } from "./useGoalModeModel";
import type { PlanModeModel } from "./usePlanModeModel";
import { useConversationModeSelectorModel } from "./useConversationModeSelectorModel";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

function createModels({
	planActive = false,
	goalComposing = false,
	canComposeGoal = true,
	goalBusy = false,
}: {
	readonly planActive?: boolean;
	readonly goalComposing?: boolean;
	readonly canComposeGoal?: boolean;
	readonly goalBusy?: boolean;
} = {}) {
	const state = { planActive, goalComposing };
	const planMode: PlanModeModel = {
		get active() {
			return state.planActive;
		},
		setActive: async (next: boolean) => {
			state.planActive = next;
		},
		onToggle: () => {
			state.planActive = !state.planActive;
		},
		handleKeyDown: () => false,
	};
	const goalMode: GoalModeModel = {
		state: null,
		get composing() {
			return state.goalComposing;
		},
		canCompose: canComposeGoal,
		busy: goalBusy,
		setComposing: (next: boolean) => {
			if (!next || (canComposeGoal && !goalBusy)) state.goalComposing = next;
		},
		onToggleCompose: () => {
			if (canComposeGoal && !goalBusy) state.goalComposing = !state.goalComposing;
		},
		submitDraft: async () => false,
		pause: async () => false,
		resume: async () => false,
		clear: async () => false,
	};
	return { planMode, goalMode, state };
}

describe("useConversationModeSelectorModel", () => {
	it("exposes Agent, Plan, and Goal modes with Agent selected by default", () => {
		const { planMode, goalMode } = createModels();
		const { result } = renderHook(() => useConversationModeSelectorModel({ planMode, goalMode }));

		expect(result.current.options.map((option) => option.mode)).toEqual(["agent", "plan", "goal"]);
		expect(result.current.selectedOption.mode).toBe("agent");
		expect(result.current.selectedOption.label).toBe("conversationModeSelector.agent.label");
		expect(result.current.classNames?.trigger).toBeUndefined();
	});

	it("switches mutually exclusively between Agent, Plan, and Goal modes", () => {
		const models = createModels({ planActive: true });
		const { result, rerender } = renderHook(
			({ plan, goal }) => useConversationModeSelectorModel({ planMode: plan, goalMode: goal }),
			{ initialProps: { plan: models.planMode, goal: models.goalMode } },
		);

		expect(result.current.selectedOption.mode).toBe("plan");
		expect(result.current.classNames?.trigger).toContain("text-primary");

		// 从计划模式切到目标模式：关闭计划模式并开启目标草稿态。
		act(() => result.current.onSelect("goal"));
		expect(models.state).toEqual({ planActive: false, goalComposing: true });

		// 重新渲染后下拉选中态反映为目标模式。
		const goalModels = createModels({ goalComposing: true });
		rerender({ plan: goalModels.planMode, goal: goalModels.goalMode });
		expect(result.current.selectedOption.mode).toBe("goal");
		expect(result.current.classNames?.trigger).toContain("text-primary");

		// 从目标模式切回智能体模式：退出目标草稿态且不开启计划模式。
		act(() => result.current.onSelect("agent"));
		expect(goalModels.state).toEqual({ planActive: false, goalComposing: false });

		// 从目标模式切到计划模式：退出目标草稿态并开启计划模式。
		const goalToPlanModels = createModels({ goalComposing: true });
		rerender({ plan: goalToPlanModels.planMode, goal: goalToPlanModels.goalMode });
		act(() => result.current.onSelect("plan"));
		expect(goalToPlanModels.state).toEqual({ planActive: true, goalComposing: false });
	});

	it("disables Goal mode when an active goal is already running in the session", () => {
		const models = createModels({ canComposeGoal: false });
		const { result } = renderHook(() => useConversationModeSelectorModel({ planMode: models.planMode, goalMode: models.goalMode }));

		const goalOption = result.current.options.find((option) => option.mode === "goal");
		expect(goalOption?.disabled).toBe(true);
		expect(goalOption?.title).toBe("conversationModeSelector.goal.unavailable");

		act(() => result.current.onSelect("goal"));
		expect(models.state).toEqual({ planActive: false, goalComposing: false });
	});
});
