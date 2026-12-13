// @vitest-environment jsdom
import { getDefaultStore } from "jotai";
import { describe, expect, it } from "vitest";
import { appshotAttachmentAtom, attachedImagesAtom, inputValueAtom } from "./chat-atoms";
import {
	clearCurrentSessionInputDraft,
	draftSessionKeysAtom,
	switchSessionInputDraftScope,
	teamSessionDraftMapAtom,
} from "./session-input-draft";
import {
	appendInputHistoryEntry,
	collectDraftSessionKeys,
	INPUT_HISTORY_MAX,
	isSessionInputDraftEmpty,
	newSessionInputDraftKey,
	sameStringSet,
} from "./session-input-draft-logic";

describe("appendInputHistoryEntry", () => {
	it("skips empty / whitespace", () => {
		expect(appendInputHistoryEntry([], "")).toEqual([]);
		expect(appendInputHistoryEntry([], "  \n")).toEqual([]);
		expect(appendInputHistoryEntry(["a"], "   ")).toEqual(["a"]);
	});

	it("appends trimmed text", () => {
		expect(appendInputHistoryEntry([], "  hello  ")).toEqual(["hello"]);
		expect(appendInputHistoryEntry(["a"], "b")).toEqual(["a", "b"]);
	});

	it("dedupes consecutive duplicates", () => {
		expect(appendInputHistoryEntry(["a", "b"], "b")).toEqual(["a", "b"]);
		expect(appendInputHistoryEntry(["a", "b"], "B")).toEqual(["a", "b", "B"]);
	});

	it("caps length from the front", () => {
		const filled = Array.from({ length: INPUT_HISTORY_MAX }, (_, i) => `m${i}`);
		const next = appendInputHistoryEntry(filled, "newest");
		expect(next).toHaveLength(INPUT_HISTORY_MAX);
		expect(next[0]).toBe("m1");
		expect(next[next.length - 1]).toBe("newest");
	});
});

describe("isSessionInputDraftEmpty", () => {
	it("treats whitespace-only text without skill/appshot/images as empty", () => {
		expect(isSessionInputDraftEmpty({ text: "  ", appshot: null })).toBe(true);
		expect(isSessionInputDraftEmpty({ text: "@scene:x", appshot: null })).toBe(false);
		expect(
			isSessionInputDraftEmpty({
				text: "",
				appshot: null,
				attachedImages: [{ id: "img-1", data: "YWJj", mimeType: "image/png", name: "pasted.png" }],
			}),
		).toBe(false);
	});
});

describe("newSessionInputDraftKey", () => {
	it("prefixes cwd", () => {
		expect(newSessionInputDraftKey("C:\\proj")).toBe("new:C:\\proj");
	});
});

it("restores text and the pending appshot independently across workspaces with the same cwd", () => {
	const store = getDefaultStore();
	const cwd = "/shared/chat";
	const main = newSessionInputDraftKey(cwd);
	const work = newSessionInputDraftKey(cwd, "work");
	const attachment = {
		id: "capture",
		appName: "Tengen",
		windowTitle: "Work",
		documentPath: null,
		imagePath: "/tmp/capture.png",
		iconPath: null,
		textPath: null,
		capturedAt: 1,
	};
	try {
		switchSessionInputDraftScope(main);
		store.set(inputValueAtom, "Main draft");
		switchSessionInputDraftScope(work);
		expect(store.get(inputValueAtom)).toBe("");
		store.set(inputValueAtom, "Work draft");
		store.set(appshotAttachmentAtom, attachment);
		switchSessionInputDraftScope(main);
		expect(store.get(inputValueAtom)).toBe("Main draft");
		expect(store.get(appshotAttachmentAtom)).toBeNull();
		switchSessionInputDraftScope(work);
		expect(store.get(inputValueAtom)).toBe("Work draft");
		expect(store.get(appshotAttachmentAtom)).toEqual(attachment);
	} finally {
		clearCurrentSessionInputDraft();
		switchSessionInputDraftScope(main);
		clearCurrentSessionInputDraft();
		switchSessionInputDraftScope(null);
	}
});

describe("collectDraftSessionKeys & draftSessionKeysAtom", () => {
	it("collects non-empty conversation and team drafts while excluding new-session and blank drafts", () => {
		const keys = collectDraftSessionKeys(
			{
				"/proj/a.jsonl": { text: "WIP note", appshot: null },
				"/proj/whitespace.jsonl": { text: "   \n", appshot: null },
				"/proj/capture.jsonl": { text: "", appshot: null, captures: [{ id: "c1" }] },
				"new:/proj": { text: "unsent new session", appshot: null },
				"new-space:work:/proj": { text: "unsent space new session", appshot: null },
			},
			{
				"team-1": "ask reviewer",
				"team-blank": "  ",
			},
		);

		expect([...keys].sort()).toEqual([
			"agent-team:team-1",
			"conversation:/proj/a.jsonl",
			"conversation:/proj/capture.jsonl",
		]);
		expect(sameStringSet(keys, new Set(keys))).toBe(true);
		expect(sameStringSet(keys, new Set(["agent-team:team-1"]))).toBe(false);
	});

	it("updates draftSessionKeysAtom on scope switch/clear and preserves set identity during consecutive team edits", () => {
		const store = getDefaultStore();
		const sessionA = "/workspace/session-a.jsonl";
		const sessionB = "/workspace/session-b.jsonl";
		try {
			switchSessionInputDraftScope(sessionA);
			store.set(inputValueAtom, "Draft for A");
			expect(store.get(draftSessionKeysAtom).has(`conversation:${sessionA}`)).toBe(false);

			// 切到会话 B 后，A 的草稿落盘进入集合。
			switchSessionInputDraftScope(sessionB);
			expect(store.get(draftSessionKeysAtom).has(`conversation:${sessionA}`)).toBe(true);
			expect(store.get(draftSessionKeysAtom).has(`conversation:${sessionB}`)).toBe(false);

			// 切回 A 清空再离开，A 从集合移除。
			switchSessionInputDraftScope(sessionA);
			clearCurrentSessionInputDraft();
			switchSessionInputDraftScope(sessionB);
			expect(store.get(draftSessionKeysAtom).has(`conversation:${sessionA}`)).toBe(false);

			// 团队会话连续敲字时，集合键未变应保持同一引用避免侧栏重复渲染。
			store.set(teamSessionDraftMapAtom, { "team-s1": "h" });
			const firstSet = store.get(draftSessionKeysAtom);
			expect(firstSet.has("agent-team:team-s1")).toBe(true);
			store.set(teamSessionDraftMapAtom, { "team-s1": "hello" });
			expect(store.get(draftSessionKeysAtom)).toBe(firstSet);

			store.set(teamSessionDraftMapAtom, { "team-s1": "   " });
			expect(store.get(draftSessionKeysAtom).has("agent-team:team-s1")).toBe(false);
		} finally {
			store.set(teamSessionDraftMapAtom, {});
			switchSessionInputDraftScope(sessionA);
			clearCurrentSessionInputDraft();
			switchSessionInputDraftScope(sessionB);
			clearCurrentSessionInputDraft();
			switchSessionInputDraftScope(null);
		}
	});
});

it("preserves inline attachedImages without path tokens across session switch A -> B -> A", () => {
	const store = getDefaultStore();
	const inlineImage = { id: "inline-1", data: "aW5saW5l", mimeType: "image/png", name: "inline.png" };
	try {
		switchSessionInputDraftScope("/repo/s1.jsonl");
		store.set(attachedImagesAtom, [inlineImage]);
		switchSessionInputDraftScope("/repo/s2.jsonl");
		expect(store.get(attachedImagesAtom)).toEqual([]);
		switchSessionInputDraftScope("/repo/s1.jsonl");
		expect(store.get(attachedImagesAtom)).toEqual([inlineImage]);
	} finally {
		clearCurrentSessionInputDraft();
		switchSessionInputDraftScope("/repo/s2.jsonl");
		clearCurrentSessionInputDraft();
		switchSessionInputDraftScope(null);
	}
});
