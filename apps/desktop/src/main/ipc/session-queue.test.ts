import type { IpcRenderer } from "electron";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSessionApi } from "../../preload/apis/session.js";
import { registerSessionQueueIpc } from "./session-queue.js";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
			handlers.set(channel, handler),
		removeHandler: (channel: string) => handlers.delete(channel),
	},
}));

function fixture() {
	let commit!: () => void;
	const gate = new Promise<void>((resolve) => {
		commit = resolve;
	});
	let ids = ["one", "two"];
	let paused = true;
	const draft = { id: "one", text: "draft", attachments: [{ kind: "file" as const, path: "notes.md" }] };
	function checkSession(id: string) {
		if (id !== "s1") throw new Error("Unexpected session");
	}
	const teardown = registerSessionQueueIpc({
		getQueueState(id) {
			checkSession(id);
			return {
				paused,
				entries: ids.map((item) => ({ id: item, behavior: "followUp" as const, displayText: item })),
			};
		},
		async queueSessionContextCompactionAsync(id) {
			checkSession(id);
			ids.push("compact");
			return { status: "queued", id: "compact", pendingCount: ids.length };
		},
		async reorderQueuedMessagesAsync(id, order) {
			checkSession(id);
			await gate;
			if (order.some((item) => !ids.includes(item))) throw new Error("Stale queue");
			ids = [...order];
		},
		async recallQueuedMessageAsync(id, item) {
			checkSession(id);
			if (item !== draft.id || !ids.includes(item)) return null;
			ids = ids.filter((value) => value !== item);
			return draft;
		},
		async removeQueuedMessageAsync(id, item) {
			checkSession(id);
			if (!ids.includes(item)) return false;
			ids = ids.filter((value) => value !== item);
			return true;
		},
		async clearQueueAsync(id) {
			checkSession(id);
			await gate;
			if (paused) throw new Error("Commit failed");
			const followUp = ids;
			ids = [];
			return { steering: [], followUp };
		},
		async sendQueuedMessageNow(id, item) {
			checkSession(id);
			return ids.includes(item) ? "promoted" : "missing";
		},
		async resumeQueue(id) {
			checkSession(id);
			paused = false;
		},
	});
	onTestFinished(() => {
		commit();
		teardown();
	});
	const session = createSessionApi({
		invoke: async (channel: string, ...args: unknown[]) => {
			const handler = handlers.get(channel);
			if (!handler) throw new Error(`Missing handler: ${channel}`);
			return handler({}, ...args);
		},
	} as unknown as IpcRenderer).session;
	const queued = async () => (await session.getQueueState("s1")).entries.map((item) => item.id);
	return { session, queued, draft, commit };
}

it("经原 preload 排队压缩、排序、取回附件和移除，提交前不报告排序完成", async () => {
	const { session, queued, draft, commit } = fixture();
	expect(await session.queueContextCompaction("s1")).toEqual({ status: "queued", id: "compact", pendingCount: 3 });
	let acknowledged = false;
	const pending = session.reorderQueuedMessages("s1", ["two", "one", "compact"]).then(() => {
		acknowledged = true;
	});
	expect(await queued()).toEqual(["one", "two", "compact"]);
	expect(acknowledged).toBe(false);
	commit();
	await pending;
	expect(await queued()).toEqual(["two", "one", "compact"]);
	expect(await session.recallQueuedMessage("s1", "one")).toEqual(draft);
	expect(await session.recallQueuedMessage("s1", "one")).toBeNull();
	expect(await session.removeQueuedMessage("s1", "one")).toBe(false);
	expect(await session.removeQueuedMessage("s1", "compact")).toBe(true);
	expect(await session.sendQueuedMessageNow("s1", "two")).toBe("promoted");
	await session.resumeQueue("s1");
	await expect(session.clearQueue("s1")).resolves.toBeUndefined();
	expect(await queued()).toEqual([]);
});

it("重排冲突和清空提交失败会拒绝原 IPC 请求，不能假装已完成", async () => {
	const { session, queued, commit } = fixture();
	const pending = session.clearQueue("s1");
	commit();
	await expect(pending).rejects.toThrow("Commit failed");
	await expect(session.reorderQueuedMessages("s1", ["gone"])).rejects.toThrow("Stale queue");
	expect(await queued()).toEqual(["one", "two"]);
});

it("无效队列参数仍由主进程拒绝", async () => {
	const { session, queued } = fixture();
	await expect(session.clearQueue(" ")).rejects.toThrow("Invalid sessionId");
	await expect(session.recallQueuedMessage("s1", "")).rejects.toThrow("Invalid itemId");
	await expect(session.reorderQueuedMessages("s1", [""])).rejects.toThrow(/itemIds/);
	expect(await queued()).toEqual(["one", "two"]);
});
