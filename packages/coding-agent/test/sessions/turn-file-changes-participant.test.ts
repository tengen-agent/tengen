import {
	createEmptyConversationDocument,
	type RuntimeCustomEntryInput,
	TURN_FILE_CHANGES_CUSTOM_TYPE,
	type TurnFileChangesRecord,
} from "@tengen/runtime-core";
import { describe, expect, it } from "vitest";
import { TurnFileChangesParticipant } from "../../src/sessions/turn-changes/turn-file-changes-participant.js";

function bytes(text: string): Uint8Array {
	return Buffer.from(text, "utf-8");
}

function createMemorySnapshotStore() {
	const blobs = new Map<string, Uint8Array>();
	let counter = 0;
	return {
		blobs,
		store: {
			async putBlob(sessionKey: string, data: Uint8Array): Promise<string> {
				const id = `blob-${++counter}`;
				blobs.set(`${sessionKey}:${id}`, data);
				return id;
			},
		},
	};
}

describe("TurnFileChangesParticipant", () => {
	it("persists nothing for read-only turns with no file mutations", async () => {
		const appended: RuntimeCustomEntryInput[] = [];
		const committed: TurnFileChangesRecord[] = [];
		const { store, blobs } = createMemorySnapshotStore();
		const participant = new TurnFileChangesParticipant({
			cwd: "/repo",
			resolveSessionKey: () => "/sessions/s1.jsonl",
			snapshotStore: store,
			onTurnChangesCommitted: (record) => committed.push(record),
		});
		participant.initialize(createEmptyConversationDocument({ sessionId: "s1", cwd: "/repo", createdAt: 100 }), {
			appendCustomEntry: async (entry) => {
				appended.push(entry);
			},
		});

		await participant.onSessionEvent({
			type: "turn.started",
			sessionId: "s1",
			turnId: "t1",
			snapshotId: "snap-1",
			timestamp: 100,
		});
		await participant.onSessionEvent({
			type: "turn.completed",
			sessionId: "s1",
			turnId: "t1",
			stopReason: "stop",
			timestamp: 200,
		});

		expect(appended).toHaveLength(0);
		expect(committed).toHaveLength(0);
		expect(blobs.size).toBe(0);
	});

	it("merges multiple edits to the same file into net turn diff and drops net-zero files", async () => {
		const appended: RuntimeCustomEntryInput[] = [];
		const committed: TurnFileChangesRecord[] = [];
		const { store } = createMemorySnapshotStore();
		const participant = new TurnFileChangesParticipant({
			cwd: "/repo",
			resolveSessionKey: () => "/sessions/s1.jsonl",
			snapshotStore: store,
			onTurnChangesCommitted: (record) => committed.push(record),
		});
		participant.initialize(createEmptyConversationDocument({ sessionId: "s1", cwd: "/repo", createdAt: 100 }), {
			appendCustomEntry: async (entry) => {
				appended.push(entry);
			},
		});

		await participant.onSessionEvent({
			type: "turn.started",
			sessionId: "s1",
			turnId: "t1",
			snapshotId: "snap-1",
			timestamp: 100,
		});
		// Edit a.ts twice: net change is +2 / -1
		participant.recordMutation({
			toolName: "edit",
			absolutePath: "/repo/a.ts",
			relativePath: "a.ts",
			operation: "modified",
			beforeBytes: bytes("one\ntwo\n"),
			afterBytes: bytes("one\nTWO\n"),
			binary: false,
			oversized: false,
		});
		participant.recordMutation({
			toolName: "edit",
			absolutePath: "/repo/a.ts",
			relativePath: "a.ts",
			operation: "modified",
			beforeBytes: bytes("one\nTWO\n"),
			afterBytes: bytes("one\nTWO\nthree\n"),
			binary: false,
			oversized: false,
		});
		// Edit revert-me.ts and restore original text: net-zero, should vanish
		participant.recordMutation({
			toolName: "edit",
			absolutePath: "/repo/revert-me.ts",
			relativePath: "revert-me.ts",
			operation: "modified",
			beforeBytes: bytes("same\n"),
			afterBytes: bytes("changed\n"),
			binary: false,
			oversized: false,
		});
		participant.recordMutation({
			toolName: "edit",
			absolutePath: "/repo/revert-me.ts",
			relativePath: "revert-me.ts",
			operation: "modified",
			beforeBytes: bytes("changed\n"),
			afterBytes: bytes("same\n"),
			binary: false,
			oversized: false,
		});
		// Newly added file edited again in same turn stays status "A"
		participant.recordMutation({
			toolName: "write",
			absolutePath: "/repo/new.ts",
			relativePath: "new.ts",
			operation: "added",
			beforeBytes: null,
			afterBytes: bytes("alpha\n"),
			binary: false,
			oversized: false,
		});
		participant.recordMutation({
			toolName: "edit",
			absolutePath: "/repo/new.ts",
			relativePath: "new.ts",
			operation: "modified",
			beforeBytes: bytes("alpha\n"),
			afterBytes: bytes("alpha\nbeta\n"),
			binary: false,
			oversized: false,
		});
		// Outside workspace path is ignored
		participant.recordMutation({
			toolName: "write",
			absolutePath: "/tmp/external.txt",
			relativePath: null,
			operation: "added",
			beforeBytes: null,
			afterBytes: bytes("ignored\n"),
			binary: false,
			oversized: false,
		});

		await participant.onSessionEvent({
			type: "turn.completed",
			sessionId: "s1",
			turnId: "t1",
			stopReason: "stop",
			timestamp: 200,
		});

		expect(appended).toHaveLength(1);
		expect(appended[0].customType).toBe(TURN_FILE_CHANGES_CUSTOM_TYPE);
		expect(committed).toHaveLength(1);
		const record = committed[0];
		expect(record.turnId).toBe("t1");
		expect(
			record.files.map((f) => ({
				path: f.path,
				status: f.status,
				add: f.additions,
				del: f.deletions,
				rev: f.reversible,
			})),
		).toEqual([
			{ path: "a.ts", status: "M", add: 2, del: 1, rev: true },
			{ path: "new.ts", status: "A", add: 2, del: 0, rev: true },
		]);
		expect(record.additions).toBe(4);
		expect(record.deletions).toBe(1);
	});
});
