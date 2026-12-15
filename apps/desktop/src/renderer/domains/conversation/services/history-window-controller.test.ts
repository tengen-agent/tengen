// @vitest-environment jsdom
import { conversationFeedAtom } from "@shared/store/chat-atoms";
import type { HistoryEntry } from "@tengen/runtime-core";
import { createStore } from "jotai";
import { expect, it, vi } from "vitest";
import type { HistoryWindowOpen, HistoryWindowPage } from "../../../../shared/history-window";
import { fullHistoryToChat } from "./chat-service";
import { dispatchConversationFeed, resetConversationFeed } from "./conversation-feed-store";
import { HistoryWindowController } from "./history-window-controller";
import {
	historyPlaceholderHeight,
	historyToolText,
	requestHistoryRange,
	searchHistoryRows,
} from "./history-window-view";

const original = "  original tool output\n";
function records(page: number, deferred = true): HistoryEntry[] {
	const turnId = `t-${page}`;
	const toolCallId = `call-${page}`;
	return [
		{
			type: "message",
			turnId,
			entryId: `u-${page}`,
			message: { role: "user", content: `question ${page}`, timestamp: page },
		},
		{
			type: "message",
			turnId,
			entryId: `a-${page}`,
			message: {
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "test",
				timestamp: page,
				stopReason: "toolUse",
				usage: {
					input: 1,
					output: 1,
					totalTokens: 2,
					cacheRead: 0,
					cacheWrite: 0,
					cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
				},
				content: [
					{ type: "text", text: `answer ${page}` },
					{ type: "toolCall", name: "read", id: toolCallId, arguments: {} },
				],
			},
		},
		{
			type: "message",
			turnId,
			entryId: `r-${page}`,
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId,
				isError: false,
				timestamp: page,
				content: [{ type: "text", text: deferred ? "" : original }],
			},
		},
	];
}
function pageData(page: number): HistoryWindowPage {
	return { page, history: records(page), deferredTools: [`call-${page}`] };
}
function open(): HistoryWindowOpen {
	return {
		handleId: "window",
		version: { sessionId: "s", journalVersion: 30, documentRevision: 30, activeLeafId: "r-9" },
		pages: Array.from({ length: 10 }, (_, i) => ({
			startIndex: i * 2,
			bytes: 500,
			rows: [
				{ kind: "user", id: `u-${i}`, entryId: `u-${i}`, turnId: `t-${i}`, height: 75, text: "preview" },
				{ kind: "agent", id: `assistant:t-${i}:1`, entryId: `a-${i}`, turnId: `t-${i}`, height: 100 },
			],
		})),
		tail: pageData(9),
	};
}
function setup(
	read: (handleId: string, page: number) => Promise<HistoryWindowPage> = async (_, page) => pageData(page),
) {
	const store = createStore();
	const closed: string[] = [];
	const errors: unknown[] = [];
	const controller = new HistoryWindowController(open(), {
		read,
		readTool: async () => original,
		close: async (id) => {
			closed.push(id);
		},
		replace: (replacements) => dispatchConversationFeed({ type: "history.page", replacements }, store),
		failed: (error) => errors.push(error),
	});
	dispatchConversationFeed({ type: "history.loaded", items: controller.items(), revision: 1 }, store);
	const items = () => store.get(conversationFeedAtom).items;
	return { controller, store, closed, items, errors };
}

it("keeps stable logical positions, reloads evicted pages, and only completes the full history on export", async () => {
	const { controller, store, closed, items, errors } = setup();
	const tail = items().at(-1);
	expect(items()).toHaveLength(20);
	expect(items().filter((item) => historyPlaceholderHeight(item) === undefined)).toHaveLength(2);
	for (const target of [0, 12, 4, 16, 0]) {
		requestHistoryRange(items(), target, target + 1);
		await vi.waitFor(() =>
			expect(items()[target + 1]).toMatchObject({ kind: "agent", text: `answer ${target / 2}` }),
		);
		expect(items().at(-1)).toBe(tail);
		expect(items().filter((item) => historyPlaceholderHeight(item) === undefined).length).toBeLessThanOrEqual(8);
	}
	const reply = items()[1];
	const tool = reply.kind === "agent" && reply.blocks[1];
	if (!tool || tool.type !== "tool_call") throw new Error("missing tool");
	expect(tool.result).toBe("");
	expect(await historyToolText(tool)?.()).toBe(original);
	const found = await searchHistoryRows(items(), "Answer 5");
	expect(found?.get("assistant:t-5:1")).toBe("answer 5");
	expect(historyPlaceholderHeight(items()[11])).toBe(100);
	const all = await controller.complete(items());
	expect(all).toStrictEqual(fullHistoryToChat(Array.from({ length: 10 }, (_, i) => records(i, false)).flat()));
	expect(tool.result).toBe("");
	expect(errors).toEqual([]);
	resetConversationFeed(store);
	expect(closed).toEqual(["window"]);
});

it("ignores a pending page after switching sessions and rejects a mismatched page", async () => {
	let finish!: (data: HistoryWindowPage) => void;
	const pending = new Promise<HistoryWindowPage>((resolve) => {
		finish = resolve;
	});
	const { store, items, errors } = setup(() => pending);
	requestHistoryRange(items(), 0, 1);
	await Promise.resolve();
	resetConversationFeed(store);
	finish(pageData(0));
	await pending;
	expect(items()).toEqual([]);
	expect(errors).toEqual([]);
	const other = setup(async () => pageData(5));
	requestHistoryRange(other.items(), 0, 1);
	await vi.waitFor(() => expect(other.errors).toHaveLength(1));
	expect(historyPlaceholderHeight(other.items()[0])).toBe(75);
	resetConversationFeed(other.store);
});
