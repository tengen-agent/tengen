import {
	activeSessionAtom,
	chatMessagesAtom,
	EMPTY_TURN_REVIEW_STATE,
	liveTurnChangesByRuntimeAtom,
	setTurnReviewSessionStateAtom,
	turnReviewStateBySessionAtom,
	updateTurnReviewTurnStateAtom,
} from "@shared/store/atoms";
import { showToast } from "@shared/store/toast-atoms";
import type { TurnFileChangeItem } from "@tengen/runtime-core";
import { useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnReviewComment, TurnReviewFeedback, TurnReviewTurnState } from "../../../../shared/turn-changes";
import { collectSessionTurnChanges, type SessionTurnChangesEntry } from "../services/session-turn-changes";

const hydratedSessionPaths = new Set<string>();
let globalSubscribed = false;

/** Returns all turns with structured file changes in the currently active session. */
export function useActiveSessionTurnChanges(): {
	readonly sessionPath: string | null;
	readonly cwd: string | null;
	readonly turns: readonly SessionTurnChangesEntry[];
	readonly byMessageId: ReadonlyMap<string, SessionTurnChangesEntry>;
	readonly byTurnId: ReadonlyMap<string, SessionTurnChangesEntry>;
} {
	const activeSession = useAtomValue(activeSessionAtom);
	const messages = useAtomValue(chatMessagesAtom);
	const liveByRuntime = useAtomValue(liveTurnChangesByRuntimeAtom);

	const liveByTurnId = activeSession?.runtimeId ? liveByRuntime[activeSession.runtimeId] : undefined;
	const collected = useMemo(() => collectSessionTurnChanges(messages, liveByTurnId), [messages, liveByTurnId]);

	return {
		sessionPath: activeSession?.sessionPath ?? null,
		cwd: activeSession?.cwd ?? null,
		...collected,
	};
}

/** Hydrates and subscribes to persisted turn-review state (`revertedPaths` + `feedback`) for `sessionPath`. */
export function useTurnReviewState(
	sessionPath: string | null | undefined,
	turnId: string | null | undefined,
): TurnReviewTurnState {
	const statesBySession = useAtomValue(turnReviewStateBySessionAtom);
	const setSessionState = useSetAtom(setTurnReviewSessionStateAtom);
	const updateTurnState = useSetAtom(updateTurnReviewTurnStateAtom);

	useEffect(() => {
		if (globalSubscribed || typeof window === "undefined" || !window.tengen?.turnChanges?.onStateUpdated) return;
		globalSubscribed = true;
		window.tengen.turnChanges.onStateUpdated((event) => {
			updateTurnState({
				sessionPath: event.sessionPath,
				turnId: event.turnId,
				state: {
					revertedPaths: event.revertedPaths,
					feedback: event.feedback,
				},
			});
		});
	}, [updateTurnState]);

	useEffect(() => {
		if (!sessionPath || hydratedSessionPaths.has(sessionPath)) return;
		if (typeof window === "undefined" || !window.tengen?.turnChanges?.getSessionState) return;
		hydratedSessionPaths.add(sessionPath);
		void window.tengen.turnChanges
			.getSessionState(sessionPath)
			.then((state) => setSessionState({ sessionPath, state }))
			.catch(() => {
				hydratedSessionPaths.delete(sessionPath);
			});
	}, [sessionPath, setSessionState]);

	if (!sessionPath || !turnId) return EMPTY_TURN_REVIEW_STATE;
	return statesBySession[sessionPath]?.turns[turnId] ?? EMPTY_TURN_REVIEW_STATE;
}

export interface PendingTurnConflict {
	readonly paths: readonly string[];
	readonly direction: "revert" | "restore";
	readonly edited: readonly string[];
}

export function useTurnFileActions(input: {
	readonly sessionPath: string | null;
	readonly cwd: string | null;
	readonly turnId: string;
	readonly items: readonly TurnFileChangeItem[];
}) {
	const { t } = useTranslation("chat");
	const updateTurnState = useSetAtom(updateTurnReviewTurnStateAtom);
	const currentState = useTurnReviewState(input.sessionPath, input.turnId);
	const [busy, setBusy] = useState(false);
	const [conflict, setConflict] = useState<PendingTurnConflict | null>(null);

	const run = useCallback(
		async (paths: readonly string[], direction: "revert" | "restore", force: boolean): Promise<void> => {
			if (!input.sessionPath || !input.cwd || paths.length === 0) return;
			setBusy(true);
			try {
				const result = await window.tengen.turnChanges.applyFiles({
					sessionPath: input.sessionPath,
					cwd: input.cwd,
					turnId: input.turnId,
					paths,
					direction,
					force,
					items: input.items,
				});
				if (result.status === "conflict") {
					setConflict({ paths: [...paths], direction, edited: result.paths });
					return;
				}
				updateTurnState({
					sessionPath: input.sessionPath,
					turnId: input.turnId,
					state: {
						revertedPaths: result.revertedPaths,
						feedback: currentState.feedback,
					},
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				showToast({
					variant: "error",
					message: `${t(direction === "revert" ? "turnReview.panel.revertFailed" : "turnReview.panel.restoreFailed")}: ${message}`,
				});
			} finally {
				setBusy(false);
			}
		},
		[currentState.feedback, input.cwd, input.items, input.sessionPath, input.turnId, t, updateTurnState],
	);

	const apply = useCallback(
		(paths: readonly string[], direction: "revert" | "restore") => {
			if (!busy) void run(paths, direction, false);
		},
		[busy, run],
	);

	const confirmConflict = useCallback(() => {
		const target = conflict;
		setConflict(null);
		if (target) void run(target.paths, target.direction, true);
	}, [conflict, run]);

	const cancelConflict = useCallback(() => setConflict(null), []);

	return { busy, conflict, apply, confirmConflict, cancelConflict };
}

export function useTurnReviewFeedbackActions(sessionPath: string | null, turnId: string | null) {
	const current = useTurnReviewState(sessionPath, turnId);
	const updateTurnState = useSetAtom(updateTurnReviewTurnStateAtom);

	const save = useCallback(
		(nextFeedback: TurnReviewFeedback) => {
			if (!sessionPath || !turnId) return;
			updateTurnState({
				sessionPath,
				turnId,
				state: { revertedPaths: current.revertedPaths, feedback: nextFeedback },
			});
			void window.tengen?.turnChanges?.saveFeedback({
				sessionPath,
				turnId,
				feedback: nextFeedback,
			});
		},
		[current.revertedPaths, sessionPath, turnId, updateTurnState],
	);

	const addComment = useCallback(
		(comment: Omit<TurnReviewComment, "id">) => {
			const id = `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
			save({
				...current.feedback,
				comments: [...current.feedback.comments, { ...comment, id }],
			});
		},
		[current.feedback, save],
	);

	const removeComment = useCallback(
		(id: string) => {
			save({
				...current.feedback,
				comments: current.feedback.comments.filter((c) => c.id !== id),
			});
		},
		[current.feedback, save],
	);

	const setNote = useCallback(
		(note: string) => {
			save({ ...current.feedback, note });
		},
		[current.feedback, save],
	);

	const clearFeedback = useCallback(() => {
		save({ comments: [], note: "" });
	}, [save]);

	return {
		feedback: current.feedback,
		addComment,
		removeComment,
		setNote,
		clearFeedback,
	};
}

/** Test helper: reset hydration tracking between isolated test runs. */
export function resetTurnReviewHydrationForTest(): void {
	hydratedSessionPaths.clear();
	globalSubscribed = false;
}
