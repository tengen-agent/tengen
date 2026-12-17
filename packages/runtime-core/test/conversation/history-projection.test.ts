import { describe, expect, it } from "vitest";
import {
	applyConversationDocumentCommand,
	type ConversationDocumentEntry,
	type ConversationDocumentMessageEntry,
	createSeededConversationDocument,
	projectConversationDocumentHistory,
	selectConversationDocumentBranch,
} from "../../src/conversation/index.js";

import { RuntimeSessionProjection } from "../../src/runtime-host/runtime-session-projection.js";

const identity = { sessionId: "history", createdAt: 0 };

function user(id: string, parentId: string | null, time: number): ConversationDocumentMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(time).toISOString(),
		message: { role: "user", content: id, timestamp: time },
	};
}

function marker(id: string, parentId: string): ConversationDocumentEntry {
	return { type: "custom", id, parentId, customType: "metadata", timestamp: new Date(0).toISOString() };
}

describe("conversation history branches", () => {
	it("追加元数据不改变消息，切换分支或改写前缀时重新投影", () => {
		const initial = createSeededConversationDocument(identity, [user("a", null, 1), user("b", null, 2)], "a");
		const projection = new RuntimeSessionProjection({ ...identity, version: 0, events: [], messages: [] }, initial);
		const appended = applyConversationDocumentCommand(initial, {
			type: "custom.append",
			entryId: "state",
			customType: "progress",
			timestamp: new Date(3).toISOString(),
		}).document;
		projection.replaceDocument(appended);
		expect(projection.readMessages()).toMatchObject([{ content: "a" }]);
		expect(projection.readDocument().activeLeafId).toBe("state");
		const switched = applyConversationDocumentCommand(appended, { type: "active_leaf.set", entryId: "b" }).document;
		projection.replaceDocument(switched);
		expect(projection.readMessages()).toMatchObject([{ content: "b" }]);
		const edited = { ...user("edited", null, 4), id: "b" };
		projection.replaceDocument({
			...switched,
			entries: [initial.entries[0], edited, appended.entries[2], marker("tail", "b")],
			activeLeafId: "tail",
			revision: switched.revision + 1,
		});
		expect(projection.readMessages()).toMatchObject([{ content: "edited" }]);
	});
	it("switches user versions across transparent entries, preferring direct siblings and preserving timestamp ties", () => {
		const document = createSeededConversationDocument(
			identity,
			[
				user("root", null, 0),
				marker("meta", "root"),
				user("last", "meta", 4),
				user("first", "meta", 1),
				user("second", "meta", 1),
				{ ...user("internal", "meta", 2), origin: { kind: "continuation", source: "model-length" } },
				user("after-internal", "internal", 3),
				marker("other-meta", "root"),
				user("other", "other-meta", 2),
				marker("nested-meta", "other"),
				user("nested", "nested-meta", 3),
			],
			"last",
		);
		expect(projectConversationDocumentHistory(document)).toMatchObject([
			{ entryId: "root", branch: { siblings: ["root"], index: 0 } },
			{ entryId: "last", branch: { siblings: ["first", "second", "last"], index: 2 } },
		]);

		const selected = applyConversationDocumentCommand(document, { type: "branch.select", entryId: "other" });
		expect(selectConversationDocumentBranch(selected.document).map((entry) => entry.id)).toEqual([
			"root",
			"other-meta",
			"other",
			"nested-meta",
			"nested",
		]);
		expect(projectConversationDocumentHistory(selected.document)).toMatchObject([
			{ entryId: "root", branch: { siblings: ["root"], index: 0 } },
			{ entryId: "other", branch: { siblings: ["first", "second", "other", "last"], index: 2 } },
			{ entryId: "nested", branch: { siblings: ["nested"], index: 0 } },
		]);
	});

	it("bounds parent reads for long history with an inactive edit and many versions sharing a transparent chain", () => {
		const entries: ConversationDocumentEntry[] = [user("root", null, 0), user("unused", null, 1)];
		let parent = "root";
		for (let i = 0; i < 256; i++) {
			entries.push(user(`question-${i}`, parent, i));
			parent = `question-${i}`;
		}
		for (let i = 0; i < 64; i++) {
			entries.push(marker(`marker-${i}`, parent));
			parent = `marker-${i}`;
		}
		const versions = Array.from({ length: 128 }, (_, i) => `edit-${i}`);
		entries.push(...versions.map((id, i) => user(id, parent, i)));
		const document = createSeededConversationDocument(identity, entries, "edit-12");
		// 数输入图的父边读取量而非耗时，避免不同机器的性能波动。
		let parentReads = 0;
		const measured = entries.map((entry) => ({
			...entry,
			get parentId() {
				parentReads++;
				return entry.parentId;
			},
		}));
		const history = projectConversationDocumentHistory({ ...document, entries: measured });
		expect(history).toHaveLength(258);
		expect(history[0]).toMatchObject({ branch: { siblings: ["root", "unused"], index: 0 } });
		expect(history.at(-1)).toMatchObject({ entryId: "edit-12", branch: { siblings: versions, index: 12 } });
		expect(parentReads).toBeLessThan(16 * entries.length);
	});
});
