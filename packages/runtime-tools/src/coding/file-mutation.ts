/**
 * Single file mutation committed by a structured file editing tool (`edit` / `write`).
 *
 * Emitted only after the write has actually succeeded on disk (local or remote).
 * Failures in observers must never break or roll back the committed tool call.
 */
export interface CodingToolFileMutation {
	readonly toolName: "edit" | "write";
	/** Canonical path on the tool's target host (local path or remote POSIX path). */
	readonly absolutePath: string;
	/**
	 * Workspace-relative POSIX path (`a/b/c.ts`) when the file lives inside the
	 * session cwd; `null` when the target path is outside the workspace root.
	 */
	readonly relativePath: string | null;
	readonly operation: "added" | "modified";
	/**
	 * Raw bytes before the write. `null` when the file did not exist (`operation === "added"`)
	 * or when snapshot capture was skipped (`oversized === true`).
	 */
	readonly beforeBytes: Uint8Array | null;
	/**
	 * Raw bytes after the write. `null` when snapshot capture was skipped (`oversized === true`).
	 */
	readonly afterBytes: Uint8Array | null;
	/** True when either side contains binary data (e.g. NUL bytes in the overwritten target). */
	readonly binary: boolean;
	/** True when either side exceeded the inline snapshot byte budget. */
	readonly oversized: boolean;
}

export type CodingToolFileMutationListener = (mutation: CodingToolFileMutation) => void | Promise<void>;

/** Maximum byte size per side captured for turn-change diffs and rollback snapshots (2 MiB). */
export const MAX_FILE_MUTATION_SNAPSHOT_BYTES = 2 * 1024 * 1024;
