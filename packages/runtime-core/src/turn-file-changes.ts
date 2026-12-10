export const TURN_FILE_CHANGES_CUSTOM_TYPE = "tengen.turn_file_changes";
export const TURN_FILE_CHANGE_STATE_CUSTOM_TYPE = "tengen.turn_file_change_state";

/** Extension observation id pushed via `session.extension` when a turn commits file changes. */
export const TURN_FILE_CHANGES_EXTENSION_ID = "turn_file_changes";
export const TURN_FILE_CHANGES_EXTENSION_EVENT = "updated";
export const TURN_FILE_CHANGE_STATE_EXTENSION_EVENT = "state_updated";

export type TurnFileChangeStatus = "A" | "M";

export interface TurnFileChangeItem {
	/** Workspace-relative POSIX path (`src/foo.ts`). */
	readonly path: string;
	readonly status: TurnFileChangeStatus;
	readonly additions: number;
	readonly deletions: number;
	readonly binary: boolean;
	readonly oversized?: boolean;
	/** Content-addressed blob id stored in session-private snapshot storage, or null for newly added / oversized files. */
	readonly beforeBlobId: string | null;
	/** Content-addressed blob id stored in session-private snapshot storage, or null for oversized files. */
	readonly afterBlobId: string | null;
	/** SHA-256 hex digest before the turn's first mutation, or null when newly added / oversized. */
	readonly beforeHash: string | null;
	/** SHA-256 hex digest after the turn's final mutation, or null when oversized. */
	readonly afterHash: string | null;
	/** True when rollback/restore snapshots are available for this entry. */
	readonly reversible: boolean;
}

export interface TurnFileChangesRecord {
	readonly schemaVersion: 1;
	readonly turnId: string;
	readonly cwd: string;
	readonly files: readonly TurnFileChangeItem[];
	readonly additions: number;
	readonly deletions: number;
}

export interface TurnFileChangeStateRecord {
	readonly schemaVersion: 1;
	readonly turnId: string;
	readonly revertedPaths: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
	return value === null || (typeof value === "string" && value.length > 0);
}

function parseFileChangeItem(value: unknown): TurnFileChangeItem | null {
	if (!isRecord(value)) return null;
	const {
		path,
		status,
		additions,
		deletions,
		binary,
		oversized,
		beforeBlobId,
		afterBlobId,
		beforeHash,
		afterHash,
		reversible,
	} = value;
	if (
		typeof path !== "string" ||
		path.length === 0 ||
		(status !== "A" && status !== "M") ||
		!isNonNegativeInt(additions) ||
		!isNonNegativeInt(deletions) ||
		typeof binary !== "boolean" ||
		!isNullableString(beforeBlobId) ||
		!isNullableString(afterBlobId) ||
		!isNullableString(beforeHash) ||
		!isNullableString(afterHash) ||
		typeof reversible !== "boolean"
	) {
		return null;
	}
	return {
		path,
		status,
		additions,
		deletions,
		binary,
		...(oversized === true ? { oversized: true } : {}),
		beforeBlobId,
		afterBlobId,
		beforeHash,
		afterHash,
		reversible,
	};
}

export function parseTurnFileChangesData(data: unknown): TurnFileChangesRecord | null {
	if (!isRecord(data)) return null;
	if (data.schemaVersion !== 1) return null;
	if (typeof data.turnId !== "string" || data.turnId.length === 0) return null;
	if (typeof data.cwd !== "string" || data.cwd.length === 0) return null;
	if (!Array.isArray(data.files) || data.files.length === 0) return null;
	const files: TurnFileChangeItem[] = [];
	for (const candidate of data.files) {
		const parsed = parseFileChangeItem(candidate);
		if (parsed) files.push(parsed);
	}
	if (files.length === 0) return null;
	const additions = isNonNegativeInt(data.additions)
		? data.additions
		: files.reduce((sum, item) => sum + item.additions, 0);
	const deletions = isNonNegativeInt(data.deletions)
		? data.deletions
		: files.reduce((sum, item) => sum + item.deletions, 0);
	return {
		schemaVersion: 1,
		turnId: data.turnId,
		cwd: data.cwd,
		files,
		additions,
		deletions,
	};
}

export function parseTurnFileChangeStateData(data: unknown): TurnFileChangeStateRecord | null {
	if (!isRecord(data)) return null;
	if (data.schemaVersion !== 1) return null;
	if (typeof data.turnId !== "string" || data.turnId.length === 0) return null;
	if (!Array.isArray(data.revertedPaths)) return null;
	const revertedPaths = data.revertedPaths.filter(
		(item): item is string => typeof item === "string" && item.length > 0,
	);
	return {
		schemaVersion: 1,
		turnId: data.turnId,
		revertedPaths,
	};
}
