import type { TurnFileChangesRecord } from "@tengen/runtime-core";
import { atom } from "jotai";
import type { TurnReviewFeedback, TurnReviewSessionState, TurnReviewTurnState } from "../../../shared/turn-changes";
import { activityPanelOpenAtom, activityPanelTabByProjectAtom } from "./activity-atoms";

export const TURN_REVIEW_TAB_KEY = "turn-review" as const;

export const EMPTY_TURN_REVIEW_FEEDBACK: TurnReviewFeedback = {
	comments: [],
	note: "",
};

export const EMPTY_TURN_REVIEW_STATE: TurnReviewTurnState = {
	revertedPaths: [],
	feedback: EMPTY_TURN_REVIEW_FEEDBACK,
};

/**
 * Live `turn_file_changes` records pushed over `session.extension` when a turn
 * finishes, keyed by `runtimeId -> turnId`. Bridges the window between turn end
 * and the next history reload.
 */
export const liveTurnChangesByRuntimeAtom = atom<
	Readonly<Record<string, Readonly<Record<string, TurnFileChangesRecord>>>>
>({});

/**
 * Persisted sidecar state (`revertedPaths` + unsent review comments/note) loaded
 * from the main process per `sessionPath`.
 */
export const turnReviewStateBySessionAtom = atom<Readonly<Record<string, TurnReviewSessionState>>>({});

export interface TurnReviewSelection {
	readonly sessionPath: string;
	readonly turnId: string;
	readonly path: string | null;
}

/** Selected turn & file when the user opens the native Turn Review tab. */
export const turnReviewSelectionAtom = atom<TurnReviewSelection | null>(null);

export const upsertLiveTurnChangesAtom = atom(
	null,
	(get, set, payload: { readonly runtimeId: string; readonly record: TurnFileChangesRecord }) => {
		const prev = get(liveTurnChangesByRuntimeAtom);
		const existing = prev[payload.runtimeId] ?? {};
		set(liveTurnChangesByRuntimeAtom, {
			...prev,
			[payload.runtimeId]: {
				...existing,
				[payload.record.turnId]: payload.record,
			},
		});
	},
);

export const setTurnReviewSessionStateAtom = atom(
	null,
	(get, set, payload: { readonly sessionPath: string; readonly state: TurnReviewSessionState }) => {
		const prev = get(turnReviewStateBySessionAtom);
		set(turnReviewStateBySessionAtom, {
			...prev,
			[payload.sessionPath]: payload.state,
		});
	},
);

export const updateTurnReviewTurnStateAtom = atom(
	null,
	(
		get,
		set,
		payload: {
			readonly sessionPath: string;
			readonly turnId: string;
			readonly state: TurnReviewTurnState;
		},
	) => {
		const prev = get(turnReviewStateBySessionAtom);
		const existingSession = prev[payload.sessionPath] ?? { turns: {} };
		set(turnReviewStateBySessionAtom, {
			...prev,
			[payload.sessionPath]: {
				turns: {
					...existingSession.turns,
					[payload.turnId]: payload.state,
				},
			},
		});
	},
);

export const openTurnReviewAtom = atom(
	null,
	(
		_get,
		set,
		payload: {
			readonly workspaceId?: string;
			readonly sessionPath: string;
			readonly turnId: string;
			readonly path?: string | null;
		},
	) => {
		set(turnReviewSelectionAtom, {
			sessionPath: payload.sessionPath,
			turnId: payload.turnId,
			path: payload.path ?? null,
		});
		set(activityPanelOpenAtom, true);
		if (payload.workspaceId) {
			set(activityPanelTabByProjectAtom, (prev) => new Map(prev).set(payload.workspaceId!, TURN_REVIEW_TAB_KEY));
		}
	},
);
