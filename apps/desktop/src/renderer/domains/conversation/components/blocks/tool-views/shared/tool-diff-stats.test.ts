import type { ToolCallBlock } from "@shared/store/atoms";
import { describe, expect, it } from "vitest";
import { extractToolUiDetails } from "../../../../services/chat-service";
import { getToolCallDiffStats } from "./tool-diff-stats";

function makeBlock(overrides: Partial<ToolCallBlock> = {}): ToolCallBlock {
	return {
		type: "tool_call",
		toolCallId: "tc-1",
		toolName: "edit",
		args: {},
		status: "success",
		...overrides,
	};
}

describe("getToolCallDiffStats", () => {
	it("prefers explicit uiDetails.diffStats from backend tool details", () => {
		const block = makeBlock({
			toolName: "write",
			args: { path: "mise.toml", content: "ignored\nfallback\nlines\n" },
			uiDetails: { diffStats: { additions: 2, deletions: 1 } },
		});

		expect(getToolCallDiffStats(block)).toEqual({ additions: 2, deletions: 1, estimated: false });
	});

	it("computes additions and deletions from uiDetails.diff for edit calls", () => {
		const block = makeBlock({
			toolName: "edit",
			uiDetails: {
				diff: [
					" 1 const a = 1;",
					"-2 const b = 2;",
					"+2 const b = 20;",
					"+3 const c = 30;",
					" 4 export { a, b, c };",
				].join("\n"),
			},
		});

		expect(getToolCallDiffStats(block)).toEqual({ additions: 2, deletions: 1, estimated: false });
	});

	it("falls back to args.content line count for historical write calls without diffStats", () => {
		const block = makeBlock({
			toolName: "write",
			args: { path: "mise.toml", content: "[tools]\nnode = '24'\nbun = '1.4'\n" },
		});

		expect(getToolCallDiffStats(block)).toEqual({ additions: 3, deletions: 0, estimated: true });
	});

	it("estimates parsed args only live; anchored spans do not fabricate removals", () => {
		const args = { edits: [{ oldText: "start", oldEndText: "end", newText: "one\r\ntwo\r\n" }] };
		const pending = makeBlock({ status: "pending", args });
		expect(getToolCallDiffStats(pending)).toBeNull();
		expect(getToolCallDiffStats(pending, true)).toEqual({ additions: 2, deletions: 0, estimated: true });
		expect(getToolCallDiffStats({ ...pending, status: "cancelled" }, true)).toBeNull();
		expect(getToolCallDiffStats({ ...pending, status: "error" }, true)).toBeNull();
	});

	it("ignores an empty partial replacement and common lines in short exact edits", () => {
		const pending = makeBlock({ status: "pending", args: { oldText: "same\nbefore", newText: "" } });
		expect(getToolCallDiffStats(pending, true)).toBeNull();
		expect(getToolCallDiffStats({ ...pending, args: { ...pending.args, newText: "same\nafter" } }, true)).toEqual({
			additions: 1,
			deletions: 1,
			estimated: true,
		});
	});

	it("leaves an oversized preview blank until a final result is available", () => {
		const pending = makeBlock({ toolName: "write", status: "pending", args: { content: "x\n".repeat(20_000) } });
		expect(getToolCallDiffStats(pending, true)).toBeNull();
		expect(
			getToolCallDiffStats(
				{ ...pending, status: "success", uiDetails: { diffStats: { additions: 4, deletions: 1 } } },
				true,
			),
		).toEqual({
			additions: 4,
			deletions: 1,
			estimated: false,
		});
	});

	it.each([
		["pending tool call", makeBlock({ status: "pending", uiDetails: { diffStats: { additions: 5, deletions: 1 } } })],
		["error status", makeBlock({ status: "error", uiDetails: { diffStats: { additions: 5, deletions: 1 } } })],
		[
			"isError flag",
			makeBlock({ status: "success", isError: true, uiDetails: { diffStats: { additions: 5, deletions: 1 } } }),
		],
		[
			"cancelled status",
			makeBlock({ status: "cancelled", uiDetails: { diffStats: { additions: 5, deletions: 1 } } }),
		],
		["zero-change write", makeBlock({ toolName: "write", uiDetails: { diffStats: { additions: 0, deletions: 0 } } })],
		["empty legacy write", makeBlock({ toolName: "write", args: { path: "empty.txt", content: "" } })],
		["read tool", makeBlock({ toolName: "read", args: { path: "a.ts" } })],
	])("returns null for %s", (_name, block) => {
		expect(getToolCallDiffStats(block)).toBeNull();
	});
});

describe("extractToolUiDetails diffStats extraction", () => {
	it("extracts valid non-negative integer additions/deletions and ignores malformed values", () => {
		expect(extractToolUiDetails(undefined, { additions: 20, deletions: 0 })).toEqual({
			diffStats: { additions: 20, deletions: 0 },
		});
		expect(extractToolUiDetails({ details: { additions: 3, deletions: 2 } }, undefined)).toEqual({
			diffStats: { additions: 3, deletions: 2 },
		});
		expect(extractToolUiDetails(undefined, { additions: -1, deletions: 2 })).toBeUndefined();
		expect(extractToolUiDetails(undefined, { additions: 1.5, deletions: 0 })).toBeUndefined();
		expect(extractToolUiDetails(undefined, { additions: 3 })).toBeUndefined();
	});
});
