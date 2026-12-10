import type { ChatConversationItem } from "@shared/store/atoms";
import type { TurnFileChangesRecord } from "@tengen/runtime-core";
import { describe, expect, it } from "vitest";
import { buildTurnReviewPrompt, excerptFromPatch } from "./review-prompt";
import { collectSessionTurnChanges } from "./session-turn-changes";

function makeRecord(turnId: string, paths: string[]): TurnFileChangesRecord {
	return {
		schemaVersion: 1,
		turnId,
		cwd: "/repo",
		additions: paths.length,
		deletions: 0,
		files: paths.map((path) => ({
			path,
			status: "M",
			additions: 1,
			deletions: 0,
			binary: false,
			beforeBlobId: "a".repeat(64),
			afterBlobId: "b".repeat(64),
			beforeHash: "a".repeat(64),
			afterHash: "b".repeat(64),
			reversible: true,
		})),
	};
}

function agentItem(id: string, turnId: string, turnFileChanges?: TurnFileChangesRecord): ChatConversationItem {
	return {
		kind: "agent",
		role: "assistant",
		id,
		turnId,
		authorId: "assistant",
		phase: "completed",
		blocks: [],
		...(turnFileChanges ? { turnFileChanges } : {}),
	};
}

describe("collectSessionTurnChanges", () => {
	it("attaches one card per turn on the final segment, combines history + live records, and skips read-only turns", () => {
		const turn1 = makeRecord("t1", ["a.ts"]);
		const turn3 = makeRecord("t3", ["b.ts", "c.ts"]);
		const messages: ChatConversationItem[] = [
			agentItem("a1-seg0", "t1"),
			agentItem("a1-seg1", "t1", turn1),
			agentItem("a2-readonly", "t2"),
			agentItem("a3-live", "t3"),
		];

		const collected = collectSessionTurnChanges(messages, { t3: turn3 });
		expect(collected.turns).toHaveLength(2);
		expect(collected.turns[0]).toMatchObject({ turnIndex: 1, turnId: "t1", messageId: "a1-seg1", isLatest: false });
		expect(collected.turns[1]).toMatchObject({ turnIndex: 2, turnId: "t3", messageId: "a3-live", isLatest: true });
		expect(collected.byMessageId.has("a1-seg0")).toBe(false);
		expect(collected.byMessageId.has("a2-readonly")).toBe(false);
	});
});

describe("review-prompt helpers", () => {
	it("extracts excerpts from unified diff and formats prompt with comments and reverted files", () => {
		const patch = [
			"diff --git a/app.ts b/app.ts",
			"--- a/app.ts",
			"+++ b/app.ts",
			"@@ -1,3 +1,4 @@",
			" one",
			"-old two",
			"+new two",
			"+three",
			" four",
		].join("\n");

		expect(excerptFromPatch(patch, "additions", 2, 3)).toEqual(["new two", "three"]);
		expect(excerptFromPatch(patch, "deletions", 2, 2)).toEqual(["old two"]);

		const record = makeRecord("t1", ["app.ts", "other.ts"]);
		const prompt = buildTurnReviewPrompt({
			files: record.files,
			revertedPaths: new Set(["other.ts"]),
			comments: [
				{
					id: "c1",
					path: "app.ts",
					side: "additions",
					start: 2,
					end: 3,
					body: "please rename",
					excerpt: ["new two", "three"],
				},
			],
			note: "overall looks close",
			labels: {
				intro: "Review:",
				singleLine: (l) => `L${l}`,
				lineRange: (s, e) => `L${s}-L${e}`,
				removedSuffix: "(removed)",
				revertedFiles: (f) => `Reverted: ${f}`,
			},
		});

		expect(prompt).toContain("Review:");
		expect(prompt).toContain("overall looks close");
		expect(prompt).toContain("`app.ts` L2-L3");
		expect(prompt).toContain("new two\nthree");
		expect(prompt).toContain("please rename");
		expect(prompt).toContain("Reverted: `other.ts`");
	});
});
