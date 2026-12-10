import {
	type ConversationDocument,
	type RuntimeDocumentParticipant,
	type RuntimeDocumentParticipantContext,
	TURN_FILE_CHANGES_CUSTOM_TYPE,
	type TurnFileChangeItem,
	type TurnFileChangesRecord,
} from "@tengen/runtime-core";
import type { StoredSessionEvent } from "@tengen/runtime-core/kernel";
import type { CodingToolFileMutation } from "@tengen/runtime-tools";
import * as Diff from "diff";
import type { TurnFileSnapshotStore } from "../../composition/contracts/runtime-composition-options.js";

export type { TurnFileSnapshotStore };

export interface TurnFileChangesParticipantOptions {
	readonly cwd: string;
	readonly resolveSessionKey: () => string;
	readonly snapshotStore?: TurnFileSnapshotStore;
	readonly onTurnChangesCommitted?: (record: TurnFileChangesRecord) => void;
}

interface PendingMutation {
	readonly initialOperation: "added" | "modified";
	beforeBytes: Uint8Array | null;
	afterBytes: Uint8Array | null;
	binary: boolean;
	oversized: boolean;
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
	const view = new Uint8Array(digest);
	let hex = "";
	for (let index = 0; index < view.length; index += 1) {
		hex += view[index].toString(16).padStart(2, "0");
	}
	return hex;
}

function countDiffLines(beforeText: string, afterText: string): { additions: number; deletions: number } {
	const parts = Diff.diffLines(beforeText, afterText);
	let additions = 0;
	let deletions = 0;
	for (const part of parts) {
		if (!part.added && !part.removed) continue;
		const lines = part.value.split("\n");
		if (lines.at(-1) === "") lines.pop();
		const count = lines.length;
		if (part.added) additions += count;
		else deletions += count;
	}
	return { additions, deletions };
}

/**
 * Tracks structured file mutations (`edit` / `write`) per turn inside a single
 * session, computes the net per-file change at turn end, persists lightweight
 * metadata alongside conversation history, and stores rollback blobs in the
 * host-owned snapshot store.
 */
export class TurnFileChangesParticipant implements RuntimeDocumentParticipant {
	readonly #cwd: string;
	readonly #resolveSessionKey: () => string;
	readonly #snapshotStore?: TurnFileSnapshotStore;
	readonly #onTurnChangesCommitted?: (record: TurnFileChangesRecord) => void;
	readonly #pendingByTurnId = new Map<string, Map<string, PendingMutation>>();
	#activeTurnId: string | undefined;
	#context: RuntimeDocumentParticipantContext | undefined;

	constructor(options: TurnFileChangesParticipantOptions) {
		this.#cwd = options.cwd;
		this.#resolveSessionKey = options.resolveSessionKey;
		this.#snapshotStore = options.snapshotStore;
		this.#onTurnChangesCommitted = options.onTurnChangesCommitted;
	}

	initialize(_document: ConversationDocument, context: RuntimeDocumentParticipantContext): void {
		this.#context = context;
	}

	onDocumentChanged(): void {}

	/** Records a committed `edit` or `write` mutation for the currently active turn. */
	recordMutation(mutation: CodingToolFileMutation): void {
		if (mutation.relativePath === null) return;
		const turnId = this.#activeTurnId;
		if (!turnId) return;
		let turnMap = this.#pendingByTurnId.get(turnId);
		if (!turnMap) {
			turnMap = new Map();
			this.#pendingByTurnId.set(turnId, turnMap);
		}
		const existing = turnMap.get(mutation.relativePath);
		if (!existing) {
			turnMap.set(mutation.relativePath, {
				initialOperation: mutation.operation,
				beforeBytes: mutation.oversized ? null : mutation.beforeBytes,
				afterBytes: mutation.oversized ? null : mutation.afterBytes,
				binary: mutation.binary,
				oversized: mutation.oversized,
			});
			return;
		}
		existing.binary ||= mutation.binary;
		if (mutation.oversized || existing.oversized) {
			existing.oversized = true;
			existing.beforeBytes = null;
			existing.afterBytes = null;
			return;
		}
		existing.afterBytes = mutation.afterBytes;
	}

	async onSessionEvent(event: StoredSessionEvent): Promise<void> {
		if (event.type === "turn.started" || event.type === "turn.continued") {
			this.#activeTurnId = event.turnId;
			if (!this.#pendingByTurnId.has(event.turnId)) {
				this.#pendingByTurnId.set(event.turnId, new Map());
			}
			return;
		}
		if (event.type !== "turn.completed" && event.type !== "turn.cancelled" && event.type !== "turn.failed") {
			return;
		}
		if (this.#activeTurnId === event.turnId) {
			this.#activeTurnId = undefined;
		}
		const pending = this.#pendingByTurnId.get(event.turnId);
		this.#pendingByTurnId.delete(event.turnId);
		if (!pending || pending.size === 0) return;

		const context = this.#context;
		if (!context) return;

		const sessionKey = this.#resolveSessionKey();
		const files: TurnFileChangeItem[] = [];
		const sortedPaths = [...pending.keys()].sort((left, right) => left.localeCompare(right));

		for (const path of sortedPaths) {
			const entry = pending.get(path);
			if (!entry) continue;
			const item = await this.#finalizeFile(sessionKey, path, entry);
			if (item) files.push(item);
		}

		if (files.length === 0) return;

		const record: TurnFileChangesRecord = {
			schemaVersion: 1,
			turnId: event.turnId,
			cwd: this.#cwd,
			files,
			additions: files.reduce((sum, item) => sum + item.additions, 0),
			deletions: files.reduce((sum, item) => sum + item.deletions, 0),
		};

		await context.appendCustomEntry({
			entryId: `turn-file-changes:${event.turnId}`,
			customType: TURN_FILE_CHANGES_CUSTOM_TYPE,
			data: record,
			timestamp: new Date(event.timestamp).toISOString(),
		});
		try {
			this.#onTurnChangesCommitted?.(record);
		} catch {
			// Live notification failure must not affect persisted turn record.
		}
	}

	async #finalizeFile(sessionKey: string, path: string, entry: PendingMutation): Promise<TurnFileChangeItem | null> {
		const status = entry.initialOperation === "added" ? "A" : "M";
		if (entry.oversized) {
			return {
				path,
				status,
				additions: 0,
				deletions: 0,
				binary: entry.binary,
				oversized: true,
				beforeBlobId: null,
				afterBlobId: null,
				beforeHash: null,
				afterHash: null,
				reversible: false,
			};
		}

		const beforeHash = entry.beforeBytes ? await sha256Hex(entry.beforeBytes) : null;
		const afterHash = entry.afterBytes ? await sha256Hex(entry.afterBytes) : null;

		// Net-zero edit: file ended up byte-identical to how it started this turn.
		if (status === "M" && beforeHash !== null && afterHash !== null && beforeHash === afterHash) {
			return null;
		}

		let additions = 0;
		let deletions = 0;
		if (!entry.binary && entry.afterBytes !== null) {
			const beforeText = entry.beforeBytes ? textDecoder.decode(entry.beforeBytes) : "";
			const afterText = textDecoder.decode(entry.afterBytes);
			const counts = countDiffLines(beforeText, afterText);
			additions = counts.additions;
			deletions = counts.deletions;
		}

		let beforeBlobId: string | null = null;
		let afterBlobId: string | null = null;
		if (this.#snapshotStore && entry.afterBytes !== null) {
			try {
				if (entry.beforeBytes !== null) {
					beforeBlobId = await this.#snapshotStore.putBlob(sessionKey, entry.beforeBytes);
				}
				afterBlobId = await this.#snapshotStore.putBlob(sessionKey, entry.afterBytes);
			} catch {
				beforeBlobId = null;
				afterBlobId = null;
			}
		}

		const reversible = afterBlobId !== null && (status === "A" || beforeBlobId !== null);
		return {
			path,
			status,
			additions,
			deletions,
			binary: entry.binary,
			beforeBlobId,
			afterBlobId,
			beforeHash,
			afterHash,
			reversible,
		};
	}

	dispose(): void {
		this.#pendingByTurnId.clear();
		this.#activeTurnId = undefined;
		this.#context = undefined;
	}
}
