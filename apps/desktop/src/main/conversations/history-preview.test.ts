import { EventEmitter } from "node:events";
import type { HistoryEntry } from "@tengen/runtime-core";
import type { IpcRenderer } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionApi } from "../../preload/apis/session.js";
import { HistoryPreview } from "./history-preview.js";

function message(entryId: string, content: string): HistoryEntry {
	return { type: "message", entryId, message: { role: "user", content, timestamp: 1 } };
}

const first = message("first", "x".repeat(65536));
const last = message("last", "second");
const read = async () => ({ history: [first, last] });

afterEach(() => vi.useRealTimers());

describe("HistoryPreview", () => {
	it("查看器预加载透传待办快照，不接收其他会话或取消订阅后的推送", async () => {
		const item = { id: 1, content: "检查实现", status: "pending" as const };
		const initial = { history: [first], todoItems: [item] };
		const ipc = Object.assign(new EventEmitter(), {
			invoke: async (channel: string) =>
				channel === "tengen:session:viewer-open" ? initial : { subscriptionId: "child" },
		});
		const { session } = createSessionApi(ipc as unknown as IpcRenderer);
		expect((await session.openViewer("child")).todoItems).toEqual([item]);
		const updates: unknown[] = [];
		const stop = await session.subscribeViewer("child", ({ todoItems }) => updates.push(todoItems ?? []));
		const send = (id: string, data: unknown) => ipc.emit("tengen:session:viewer-event", {}, id, data);
		send("parent", initial);
		const done = { ...item, status: "done" };
		send("child", { history: [first], todoItems: [done] });
		send("child", { history: [first] });
		stop();
		send("child", initial);
		expect(updates).toEqual([[done], []]);
	});

	it("sends no duplicate history through preload and consumes the preview once", async () => {
		const preview = new HistoryPreview();
		const ipc = {
			on: vi.fn(),
			removeListener: vi.fn(),
			invoke: async (channel: string, _id: string, arg?: string) => {
				if (channel === "tengen:session:viewer-open") return arg === "preview" ? preview.open(read) : read();
				if (channel === "tengen:session:attach")
					return {
						subscriptionId: "sub",
						snapshot: await preview.reconcile(arg, [
							message("first", "x".repeat(65536)),
							message("last", "second"),
						]),
					};
				return undefined;
			},
		} as unknown as IpcRenderer;
		const { session } = createSessionApi(ipc);
		const { history, previewId } = await session.openViewer("path", "preview");
		expect(history).toEqual([first, last]);
		expect(previewId).toEqual(expect.any(String));
		const snapshots: unknown[] = [];
		const handlers = { onSnapshot: (snapshot: unknown) => snapshots.push(snapshot), onEvent: vi.fn() };
		const close = await session.attach("session", handlers, previewId);
		close();
		const again = await session.attach("session", handlers, previewId);
		again();
		expect(snapshots).toEqual([{ history: [], reusePrefix: { previewId, count: 2 } }, { history }]);
		expect(await session.openViewer("path")).toEqual({ history });
	});

	it("compares content, not just identity, including replacement, deletion and append", async () => {
		const preview = new HistoryPreview();
		const changed = message("last", "edited");
		for (const [history, count] of [
			[[first, changed], 1],
			[[first], 1],
			[[first, last, changed], 2],
			[[changed], 0],
			[[], 0],
		] as const) {
			const { previewId } = await preview.open(read);
			const snapshot = await preview.reconcile(previewId, [...history]);
			expect(snapshot.reusePrefix?.count ?? 0).toBe(count);
			expect(snapshot.history).toEqual(history.slice(count));
		}
	});

	it("does not let late, invalid, expired or abandoned reads replace the newest preview", async () => {
		vi.useFakeTimers();
		const preview = new HistoryPreview();
		let finish!: () => void;
		const stale = preview.open(
			() =>
				new Promise((resolve) => {
					finish = () => resolve({ history: [last] });
				}),
		);
		const current = await preview.open(read);
		finish();
		expect(await stale).toEqual({ history: [last] });
		expect(await preview.reconcile("unknown", [first])).toEqual({ history: [first] });
		expect((await preview.reconcile(current.previewId, [first])).reusePrefix?.count).toBe(1);
		const expired = await preview.open(read);
		vi.advanceTimersByTime(30_001);
		expect(await preview.reconcile(expired.previewId, [first])).toEqual({ history: [first] });
		const cancelled = await preview.open(read);
		preview.clear();
		expect(await preview.reconcile(cancelled.previewId, [first])).toEqual({ history: [first] });
	});
});
