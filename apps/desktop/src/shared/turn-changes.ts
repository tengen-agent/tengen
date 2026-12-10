import type { TurnFileChangeItem } from "@tengen/runtime-core";

export const TURN_CHANGES_STATE_UPDATED_CHANNEL = "tengen:turn-changes:state-updated";

export type TurnReviewSide = "additions" | "deletions";

export interface TurnReviewComment {
	readonly id: string;
	readonly path: string;
	readonly side: TurnReviewSide;
	readonly start: number;
	readonly end: number;
	readonly body: string;
	readonly excerpt: readonly string[];
}

export interface TurnReviewFeedback {
	readonly comments: readonly TurnReviewComment[];
	readonly note: string;
}

export interface TurnReviewTurnState {
	readonly revertedPaths: readonly string[];
	readonly feedback: TurnReviewFeedback;
}

export interface TurnReviewSessionState {
	readonly turns: Readonly<Record<string, TurnReviewTurnState>>;
}

export type TurnFileDiffResult =
	| { readonly status: "ok"; readonly patch: string }
	| {
			readonly status: "binary";
			readonly beforeBase64?: string;
			readonly afterBase64?: string;
	  }
	| { readonly status: "missing-snapshot" | "oversized" | "not-found" };

export type TurnApplyFilesResult =
	| { readonly status: "done"; readonly revertedPaths: readonly string[] }
	| { readonly status: "conflict"; readonly paths: readonly string[] };

export interface TurnChangesStateUpdatedEvent {
	readonly sessionPath: string;
	readonly turnId: string;
	readonly revertedPaths: readonly string[];
	readonly feedback: TurnReviewFeedback;
}

export interface TurnChangesGetDiffRequest {
	readonly sessionPath: string;
	readonly turnId: string;
	readonly path: string;
	/** Fallback metadata when the session file has not yet flushed to disk. */
	readonly item?: TurnFileChangeItem;
}

export interface TurnChangesApplyFilesRequest {
	readonly sessionPath: string;
	readonly cwd: string;
	readonly turnId: string;
	readonly paths: readonly string[];
	readonly direction: "revert" | "restore";
	readonly force?: boolean;
	/** Fallback metadata list when the session file has not yet flushed to disk. */
	readonly items?: readonly TurnFileChangeItem[];
}

export interface TurnChangesSaveFeedbackRequest {
	readonly sessionPath: string;
	readonly turnId: string;
	readonly feedback: TurnReviewFeedback;
}

export interface DesktopTurnChangesApi {
	getSessionState(sessionPath: string): Promise<TurnReviewSessionState>;
	getFileDiff(request: TurnChangesGetDiffRequest): Promise<TurnFileDiffResult>;
	applyFiles(request: TurnChangesApplyFilesRequest): Promise<TurnApplyFilesResult>;
	saveFeedback(request: TurnChangesSaveFeedbackRequest): Promise<TurnReviewTurnState>;
	onStateUpdated(listener: (event: TurnChangesStateUpdatedEvent) => void): () => void;
}
