import { activeSessionAtom, goalStateBySessionAtom, inputValueAtom, isConversationBusyAtom } from "@shared/store/atoms";
import { showToast } from "@shared/store/toast-atoms";
import type { CodingAgentGoalState } from "@tengen/coding-agent/session-extensions";
import { useAtomValue, useSetAtom, useStore } from "jotai";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ConnectedInputBarProps, SendInteractionContext } from "../components/input-bar/types";
import { watchGoalChange } from "../services/goal-mode-entry";

export interface GoalModeModel {
	readonly state: CodingAgentGoalState | null;
	/** 主输入框的下一次真实消息同时设为目标。 */
	readonly composing: boolean;
	readonly canCompose: boolean;
	readonly busy: boolean;
	readonly setComposing: (next: boolean) => void;
	readonly onToggleCompose: () => void;
	readonly submitDraft: (overrideText?: string, context?: SendInteractionContext) => Promise<boolean>;
	readonly pause: () => Promise<boolean>;
	readonly resume: () => Promise<boolean>;
	readonly clear: () => Promise<boolean>;
}

export function useGoalModeModel(onSend: ConnectedInputBarProps["onSend"]): GoalModeModel {
	const { t } = useTranslation("chat");
	const store = useStore();
	const runtimeId = useAtomValue(activeSessionAtom)?.runtimeId;
	const states = useAtomValue(goalStateBySessionAtom);
	const setStates = useSetAtom(goalStateBySessionAtom);
	const [composeDraft, setComposeDraft] = useState(false);
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const state = runtimeId ? (states[runtimeId] ?? null) : null;
	const canCompose = !state || state.status === "complete";
	const composing = canCompose && composeDraft;

	const run = useCallback(
		async (operation: () => Promise<CodingAgentGoalState | null | undefined>): Promise<boolean> => {
			if (busyRef.current) return false;
			busyRef.current = true;
			setBusy(true);
			let observed = false;
			const release = () => {
				busyRef.current = false;
				setBusy(false);
			};
			// 首发和恢复可能等待整轮结束。收到状态后立即允许暂停，晚到的旧回执不能再写回。
			const dispose = runtimeId
				? watchGoalChange(store, runtimeId, () => {
						observed = true;
						setComposeDraft(false);
						release();
					})
				: undefined;
			try {
				const next = await operation();
				if (runtimeId && next !== undefined && !observed) {
					setStates((previous) => {
						const updated = { ...previous };
						if (next) updated[runtimeId] = next;
						else delete updated[runtimeId];
						return updated;
					});
				}
				return true;
			} catch (error) {
				console.error("[GoalMode] goal operation failed:", error);
				showToast({ variant: "error", message: t("goalMode.operationFailed") });
				return false;
			} finally {
				dispose?.();
				if (!observed) release();
			}
		},
		[runtimeId, setStates, store, t],
	);

	const submitDraft = useCallback(
		(overrideText?: string, context?: SendInteractionContext) => {
			if (!composing || store.get(isConversationBusyAtom)) return Promise.resolve(false);
			if (!overrideText?.trim() && !store.get(inputValueAtom).trim()) return Promise.resolve(false);
			return run(async () => {
				await onSend(overrideText, { ...context, startGoal: true });
				return undefined;
			});
		},
		[composing, onSend, run, store],
	);
	const pause = useCallback(
		() => (state ? run(() => window.tengen.session.pauseGoal(runtimeId!, state.goalId)) : Promise.resolve(false)),
		[run, runtimeId, state],
	);
	const resume = useCallback(
		() => (state ? run(() => window.tengen.session.resumeGoal(runtimeId!, state.goalId)) : Promise.resolve(false)),
		[run, runtimeId, state],
	);
	const clear = useCallback(
		() => (state ? run(() => window.tengen.session.clearGoal(runtimeId!, state.goalId)) : Promise.resolve(false)),
		[run, runtimeId, state],
	);
	const setComposing = useCallback(
		(next: boolean) => {
			if (next && (!canCompose || busyRef.current)) return;
			setComposeDraft(next);
		},
		[canCompose],
	);
	const onToggleCompose = useCallback(() => {
		if (!canCompose || busyRef.current) return;
		setComposeDraft((previous) => !previous);
	}, [canCompose]);

	return useMemo(
		() => ({ state, composing, canCompose, busy, setComposing, onToggleCompose, submitDraft, pause, resume, clear }),
		[state, composing, canCompose, busy, setComposing, onToggleCompose, submitDraft, pause, resume, clear],
	);
}
