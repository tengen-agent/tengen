// @vitest-environment jsdom

import { initI18n } from "@shared/i18n";
import {
	activeInputDraftKeyAtom,
	confirmDialogAtom,
	inputSegmentsAtom,
	inputValueAtom,
	isCompactingAtom,
	mentionedFilesAtom,
	pendingMessageEditAtom,
	sessionInputDraftMapAtom,
} from "@shared/store/atoms";
import { applyQueueSnapshotAtom, messageQueueBySessionAtom } from "@shared/store/message-queue-atoms";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const editorState = vi.hoisted(() => ({
	focusCount: 0,
	replacedSegments: [] as unknown[],
}));

vi.mock("../components/input-bar/editor/inputEditorHandle", () => ({
	focusInputEditor: () => {
		editorState.focusCount += 1;
	},
	replaceInputSegments: (segments: unknown) => {
		editorState.replacedSegments.push(segments);
	},
}));

import { useQueueCardModel } from "./useQueueCardModel";

initI18n();

const originalTengen = window.tengen;

beforeEach(() => {
	editorState.focusCount = 0;
	editorState.replacedSegments = [];
});

afterEach(() => {
	window.tengen = originalTengen;
});

describe("useQueueCardModel 队列提交", () => {
	it.each(["移除", "排序"])("%s未获确认或被拒绝时保留原队列，迟到回执不覆盖新快照", async (action) => {
		let reject: ((error: Error) => void) | undefined;
		const submitChange = (kind: string, sessionId: string, ids: string[]) => {
			if (kind !== action || sessionId !== "session-1") throw new Error("Wrong queue target");
			if (ids.join() !== (kind === "移除" ? "a" : "b,a")) throw new Error("Wrong queue items");
			if (reject) return Promise.resolve(kind === "移除" ? false : undefined);
			return new Promise<never>((_, fail) => {
				reject = fail;
			});
		};
		window.tengen = {
			session: {
				removeQueuedMessage: (sessionId: string, id: string) => submitChange("移除", sessionId, [id]),
				reorderQueuedMessages: (sessionId: string, ids: string[]) => submitChange("排序", sessionId, ids),
			},
		} as unknown as typeof window.tengen;
		const store = createStore();
		const snapshot = (...ids: string[]) =>
			store.set(applyQueueSnapshotAtom, "session-1", {
				paused: true,
				entries: ids.map((id) => ({ id, behavior: "followUp" as const, displayText: id })),
			});
		snapshot("a", "b");
		const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
		const { result } = renderHook(() => useQueueCardModel("session-1"), { wrapper });
		const rows = () => result.current.items.map((item) => item.id);
		const submit = () => (action === "移除" ? result.current.onRemove("a") : result.current.onReorder(["b", "a"]));
		act(submit);
		expect.soft(rows()).toEqual(["a", "b"]);
		await act(async () => {
			if (!reject) throw new Error("Missing pending IPC request");
			reject(new Error("Stale queue"));
		});
		expect.soft(rows()).toEqual(["a", "b"]);
		await act(async () => {
			submit();
		});
		expect.soft(rows()).toEqual(["a", "b"]);
		await act(async () => {
			submit();
			snapshot("b", "new");
		});
		expect(rows()).toEqual(["b", "new"]);
	});
});

describe("useQueueCardModel compaction barrier", () => {
	it("只允许压缩屏障前的消息立即发送，并在压缩执行中禁用所有立即发送入口", () => {
		const store = createStore();
		store.set(
			messageQueueBySessionAtom,
			new Map([
				[
					"session-1",
					[
						{ id: "before", behavior: "followUp", kind: "message", displayText: "before" },
						{
							id: "compact",
							behavior: "followUp",
							kind: "context_compaction",
							displayText: "context.compact",
						},
						{ id: "after", behavior: "followUp", kind: "message", displayText: "after" },
					],
				],
			]),
		);
		store.set(isCompactingAtom, false);
		const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
		const { result } = renderHook(() => useQueueCardModel("session-1"), { wrapper });

		expect(result.current.items.map((item) => [item.id, item.canSendNow])).toEqual([
			["before", true],
			["compact", false],
			["after", false],
		]);

		act(() => store.set(isCompactingAtom, true));
		expect(result.current.items.find((item) => item.id === "before")?.canSendNow).toBe(false);
	});
});

describe("useQueueCardModel edit queued message", () => {
	it("点击编辑时撤回排队消息并填回底部输入框、还原文件引用并聚焦编辑器", async () => {
		const removedRequests: Array<[string, string]> = [];
		window.tengen = {
			session: {
				recallQueuedMessage: async (sessionId: string, itemId: string) => {
					removedRequests.push([sessionId, itemId]);
					return { id: itemId, text: "请检查 @/workspace/src/app.ts 的实现" };
				},
			},
		} as unknown as typeof window.tengen;

		const store = createStore();
		store.set(activeInputDraftKeyAtom, "/tmp/session-1.jsonl");
		store.set(pendingMessageEditAtom, { entryId: "entry-old", mode: "replace" });
		store.set(
			messageQueueBySessionAtom,
			new Map([
				[
					"session-1",
					[
						{
							id: "q-1",
							behavior: "followUp",
							kind: "message",
							displayText: "请检查 @/workspace/src/app.ts 的实现",
						},
						{
							id: "q-2",
							behavior: "followUp",
							kind: "message",
							displayText: "第二条消息",
						},
					],
				],
			]),
		);
		const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
		const { result } = renderHook(() => useQueueCardModel("session-1"), { wrapper });

		expect(result.current.labels.edit).toBeTruthy();

		act(() => {
			result.current.onEdit("q-1");
		});

		await waitFor(() => {
			expect(store.get(inputValueAtom)).toBe("请检查 @/workspace/src/app.ts 的实现");
		});

		expect(removedRequests).toEqual([["session-1", "q-1"]]);
		expect(store.get(messageQueueBySessionAtom).get("session-1")?.map((item) => item.id)).toEqual(["q-2"]);
		expect(store.get(mentionedFilesAtom).map((file) => file.path)).toEqual(["/workspace/src/app.ts"]);
		expect(store.get(inputSegmentsAtom).some((segment) => segment.kind === "file")).toBe(true);
		expect(store.get(pendingMessageEditAtom)).toBeNull();
		expect(store.get(sessionInputDraftMapAtom)["/tmp/session-1.jsonl"]?.text).toBe(
			"请检查 @/workspace/src/app.ts 的实现",
		);
		expect(editorState.replacedSegments).toHaveLength(1);
		expect(editorState.focusCount).toBe(1);
	});

	it("底部输入框已有草稿时先弹确认框，确认后才撤回并覆盖草稿", async () => {
		const removedRequests: Array<[string, string]> = [];
		window.tengen = {
			session: {
				recallQueuedMessage: async (sessionId: string, itemId: string) => {
					removedRequests.push([sessionId, itemId]);
					return { id: itemId, text: "撤回的排队消息" };
				},
			},
		} as unknown as typeof window.tengen;

		const store = createStore();
		store.set(inputValueAtom, "正在写一半的草稿");
		store.set(
			messageQueueBySessionAtom,
			new Map([
				["session-1", [{ id: "q-1", behavior: "followUp", kind: "message", displayText: "撤回的排队消息" }]],
			]),
		);
		const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
		const { result } = renderHook(() => useQueueCardModel("session-1"), { wrapper });

		act(() => {
			result.current.onEdit("q-1");
		});

		const dialog = store.get(confirmDialogAtom);
		expect(dialog).not.toBeNull();
		expect(removedRequests).toEqual([]);
		expect(store.get(inputValueAtom)).toBe("正在写一半的草稿");

		act(() => {
			dialog?.onConfirm(false);
		});

		await waitFor(() => {
			expect(store.get(inputValueAtom)).toBe("撤回的排队消息");
		});
		expect(removedRequests).toEqual([["session-1", "q-1"]]);
		expect(store.get(messageQueueBySessionAtom).get("session-1")).toBeUndefined();
	});

	it("条目已被 kernel 消费（recallQueuedMessage 返回 null）时不覆盖输入框", async () => {
		const removedRequests: Array<[string, string]> = [];
		window.tengen = {
			session: {
				recallQueuedMessage: async (sessionId: string, itemId: string) => {
					removedRequests.push([sessionId, itemId]);
					return null;
				},
			},
		} as unknown as typeof window.tengen;

		const store = createStore();
		store.set(
			messageQueueBySessionAtom,
			new Map([
				["session-1", [{ id: "q-1", behavior: "followUp", kind: "message", displayText: "已发出的消息" }]],
			]),
		);
		const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
		const { result } = renderHook(() => useQueueCardModel("session-1"), { wrapper });

		act(() => {
			result.current.onEdit("q-1");
		});

		await waitFor(() => {
			expect(removedRequests).toEqual([["session-1", "q-1"]]);
		});
		expect(store.get(inputValueAtom)).toBe("");
		expect(editorState.replacedSegments).toHaveLength(0);
		expect(editorState.focusCount).toBe(0);
	});
});
