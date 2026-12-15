import { describe, expect, it } from "vitest";
import {
	assertConversationDocumentGraph,
	type ConversationDocumentEntry,
	createSeededConversationDocument,
} from "../../src/conversation/index.js";

describe("Conversation Document graph validation", () => {
	it("accepts cross-branch summaries and compaction boundaries before or after the compaction entry", () => {
		const entries: ConversationDocumentEntry[] = [
			custom("root", null),
			custom("summarized-sibling", "root"),
			{
				type: "branch_summary",
				id: "summary",
				parentId: "root",
				timestamp: timestamp(3),
				fromId: "summarized-sibling",
				summary: "summary",
			},
			{
				type: "compaction",
				id: "legacy-compaction",
				parentId: "summary",
				timestamp: timestamp(4),
				firstKeptEntryId: "root",
				summary: "legacy compacted",
				tokensBefore: 100,
			},
			{
				type: "compaction",
				id: "continuation-compaction",
				parentId: "legacy-compaction",
				timestamp: timestamp(5),
				firstKeptEntryId: "continued-tail",
				summary: "continued compacted",
				tokensBefore: 50,
			},
			custom("continued-tail", "continuation-compaction"),
			{
				type: "label",
				id: "label",
				parentId: "continued-tail",
				timestamp: timestamp(7),
				targetId: "summarized-sibling",
				label: "kept",
			},
		];

		expect(() => assertConversationDocumentGraph(entries, "label")).not.toThrow();
		expect(createSeededConversationDocument({ sessionId: "valid", createdAt: 1 }, entries, "label")).toMatchObject({
			revision: 7,
			activeLeafId: "label",
		});
	});

	it("restores a long seed with forward references and distant compaction boundaries in linear parent reads", () => {
		let reads = 0;
		const count = 512;
		const entries: ConversationDocumentEntry[] = [];
		for (let index = 0; index < count; index++) {
			const parentId = index ? String(index - 1) : null;
			if (index % 8 !== 4) {
				entries.push(custom(String(index), parentId));
				continue;
			}
			entries.push({
				type: "compaction",
				id: String(index),
				timestamp: timestamp(1),
				parentId,
				firstKeptEntryId: index % 16 === 4 ? "0" : String(count - 1),
				summary: "summary",
				tokensBefore: 100,
			});
		}
		// 只测输入边访问量，不把不同机器的绝对时间写入测试。
		const measured = entries.reverse().map((entry) => ({
			...entry,
			get parentId() {
				reads++;
				return entry.parentId;
			},
		}));
		const document = createSeededConversationDocument({ sessionId: "long", createdAt: 1 }, measured, "511");
		expect(document.activeLeafId).toBe("511");
		expect(document.entries.map(({ id }) => id)).toEqual(entries.map(({ id }) => id));
		expect(reads).toBeLessThan(count * 12);
	});

	it("reports the first invalid entry in input order and the first repeated ID in a cycle", () => {
		const cycle = [custom("tail", "b"), custom("a", "b"), custom("b", "a")];
		const invalidLabel = {
			type: "label" as const,
			id: "label",
			parentId: "later",
			timestamp: timestamp(3),
			targetId: "unknown",
		};
		const orphan = custom("later", "missing");
		expect(() => assertConversationDocumentGraph([invalidLabel, orphan, ...cycle], null)).toThrow(
			"Conversation document label target does not exist: unknown",
		);
		expect(() => assertConversationDocumentGraph([...cycle, invalidLabel, orphan], null)).toThrow(
			"Conversation document contains a cycle at b",
		);
		expect(() => assertConversationDocumentGraph([...cycle, custom("tail", null)], null)).toThrow(
			"Conversation document entry already exists: tail",
		);
	});

	it("allows self-compaction but keeps empty IDs and separate roots outside the branch", () => {
		const compaction = {
			type: "compaction" as const,
			id: "summary",
			parentId: null,
			timestamp: timestamp(1),
			firstKeptEntryId: "summary",
			summary: "summary",
			tokensBefore: 100,
		};
		expect(() => assertConversationDocumentGraph([compaction], "summary")).not.toThrow();
		expect(() => assertConversationDocumentGraph([{ ...compaction, id: "", firstKeptEntryId: "" }], null)).toThrow(
			"first kept entry is not on the same branch",
		);
		expect(() =>
			assertConversationDocumentGraph([custom("other", null), { ...compaction, firstKeptEntryId: "other" }], null),
		).toThrow("first kept entry is not on the same branch: other");
	});

	it.each([
		{
			name: "duplicate IDs",
			entries: [custom("duplicate", null), custom("duplicate", null)],
			activeLeafId: "duplicate",
			message: "entry already exists",
		},
		{
			name: "a missing parent",
			entries: [custom("orphan", "missing")],
			activeLeafId: "orphan",
			message: "parent does not exist",
		},
		{
			name: "a parent cycle",
			entries: [custom("cycle-a", "cycle-b"), custom("cycle-b", "cycle-a")],
			activeLeafId: "cycle-a",
			message: "contains a cycle",
		},
		{
			name: "a missing active leaf",
			entries: [custom("root", null)],
			activeLeafId: "missing",
			message: "active leaf does not exist",
		},
		{
			name: "a dangling branch summary source",
			entries: [
				custom("root", null),
				{
					type: "branch_summary" as const,
					id: "summary",
					parentId: "root",
					timestamp: timestamp(2),
					fromId: "missing",
					summary: "summary",
				},
			],
			activeLeafId: "summary",
			message: "branch summary source does not exist",
		},
		{
			name: "a dangling label target",
			entries: [
				custom("root", null),
				{
					type: "label" as const,
					id: "label",
					parentId: "root",
					timestamp: timestamp(2),
					targetId: "missing",
				},
			],
			activeLeafId: "label",
			message: "label target does not exist",
		},
		{
			name: "a dangling compaction boundary",
			entries: [
				custom("root", null),
				{
					type: "compaction" as const,
					id: "compaction",
					parentId: "root",
					timestamp: timestamp(2),
					firstKeptEntryId: "missing",
					summary: "summary",
					tokensBefore: 10,
				},
			],
			activeLeafId: "compaction",
			message: "first kept entry does not exist",
		},
		{
			name: "a compaction boundary on a sibling branch",
			entries: [
				custom("root", null),
				custom("left", "root"),
				custom("right", "root"),
				{
					type: "compaction" as const,
					id: "compaction",
					parentId: "left",
					timestamp: timestamp(4),
					firstKeptEntryId: "right",
					summary: "summary",
					tokensBefore: 10,
				},
			],
			activeLeafId: "compaction",
			message: "first kept entry is not on the same branch",
		},
	] satisfies readonly {
		readonly name: string;
		readonly entries: readonly ConversationDocumentEntry[];
		readonly activeLeafId: string | null;
		readonly message: string;
	}[])("rejects $name", ({ entries, activeLeafId, message }) => {
		expect(() => assertConversationDocumentGraph(entries, activeLeafId)).toThrow(message);
		expect(() =>
			createSeededConversationDocument({ sessionId: "invalid", createdAt: 1 }, entries, activeLeafId),
		).toThrow(message);
	});
});

function custom(id: string, parentId: string | null): ConversationDocumentEntry {
	return {
		type: "custom",
		id,
		parentId,
		timestamp: timestamp(1),
		customType: "fixture",
	};
}

function timestamp(second: number): string {
	return `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
}
