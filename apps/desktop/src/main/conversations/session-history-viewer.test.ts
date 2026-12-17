import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import type { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import type { HistoryWindowOpen, HistoryWindowPage } from "../../shared/history-window.js";
import type { HistoryReadRequest, HistoryReadResponse, HistoryWindowQuery } from "../session-history-worker.js";
import { SessionHistoryViewer } from "./session-history-viewer.js";

class Thread extends EventEmitter {
	readonly requests: Array<HistoryReadRequest | (HistoryWindowQuery & { requestId: number })> = [];
	postMessage(request: (typeof this.requests)[number]): void {
		this.requests.push(request);
	}
	reply(response: HistoryReadResponse): void {
		this.emit("message", response);
	}
	terminated = false;
	async terminate() {
		this.terminated = true;
		return 0;
	}
	unref = vi.fn();
}

function setup() {
	vi.useFakeTimers();
	const threads: Thread[] = [];
	const watcher = new EventEmitter();
	const handle = Object.assign(watcher, { close: () => watcher.removeAllListeners() });
	const errors: unknown[] = [];
	const viewer = new SessionHistoryViewer(
		(error) => errors.push(error),
		() => {
			const thread = new Thread();
			threads.push(thread);
			return thread as unknown as Worker;
		},
		(_path, changed) => {
			watcher.on("change", changed);
			return handle as unknown as FSWatcher;
		},
	);
	function beginOpen(handleId: string) {
		const path = `${handleId}.conversation.jsonl`;
		const response = viewer.openWindow(path, "fixture-cache");
		const thread = threads[threads.length - 1];
		const { requestId } = thread.requests[thread.requests.length - 1];
		const version = { sessionId: handleId, journalVersion: 4, documentRevision: 3, activeLeafId: "e3" };
		const pages = Array.from({ length: 6 }, (_, i) => ({
			startIndex: i,
			bytes: 128,
			rows: [{ kind: "user" as const, id: `u${i}`, entryId: `e${i}`, turnId: `t${i}`, height: 84 }],
		}));
		const window: HistoryWindowOpen = { handleId, version, pages, tail: fixturePage(5) };
		const deliver = () => thread.reply({ requestId, revision: handleId, window });
		return { thread, path, window, response, deliver };
	}
	async function open(handleId: string) {
		const { thread, path, window, response, deliver } = beginOpen(handleId);
		deliver();
		expect(await response).toEqual(window);
		return { thread, path, window };
	}
	return { threads, viewer, watcher, errors, beginOpen, open };
}

function fixturePage(page: number): HistoryWindowPage {
	return {
		page,
		history: [
			{ type: "message", entryId: `e${page}`, message: { role: "user", content: `page ${page}`, timestamp: page } },
		],
	};
}

afterEach(() => vi.useRealTimers());

it("目录摘要请求允许乱序返回，拒绝缺失的结果，闲时释放并在宿主关闭后停止", async () => {
	const { viewer, threads } = setup();
	const summary = { id: "a", path: "a", cwd: "project", firstMessage: "question", modifiedAt: 27 };
	const first = viewer.readSummary("a", "project", 27);
	const second = viewer.readSummary("b", "project", 34);
	const thread = threads[0];
	expect(thread.requests[0]).toMatchObject({ kind: "summary", path: "a", fallbackCwd: "project", fileModifiedAt: 27 });
	thread.reply({ requestId: thread.requests[1].requestId, revision: "" });
	await expect(second).rejects.toThrow(/summary/);
	vi.advanceTimersByTime(60_000);
	expect(thread.terminated).toBe(false);
	thread.reply({ requestId: thread.requests[0].requestId, revision: "", summary });
	await expect(first).resolves.toEqual(summary);
	vi.advanceTimersByTime(60_000);
	expect(thread.terminated).toBe(true);
	const pending = viewer.readSummary("c", "project", 42);
	viewer.dispose();
	await expect(pending).rejects.toThrow(/closed/);
	await expect(viewer.readSummary("d", "project", 56)).rejects.toThrow(/closed/);
	expect(threads).toHaveLength(2);
	expect(threads[1].terminated).toBe(true);
});

it("句柄只属于打开它的窗口和路径，无权访问或错误页号在发给线程前就被拒绝", async () => {
	const owner = setup();
	const foreign = setup();
	const { thread, path, window } = await owner.open("owned");
	expect(owner.viewer.windowVersion("owned", path)).toEqual(window.version);
	expect(owner.viewer.windowVersion("owned", "other.conversation.jsonl")).toBeUndefined();
	expect(foreign.viewer.windowVersion("owned", path)).toBeUndefined();
	await expect(foreign.viewer.readPage("owned", 0)).rejects.toThrow();
	foreign.viewer.closeWindow("owned");
	expect(foreign.threads).toHaveLength(0);
	expect(owner.viewer.windowVersion("owned", path)).toEqual(window.version);
	for (const page of [-1, 1.5, Number.NaN, Infinity, window.pages.length]) {
		await expect(owner.viewer.readPage("owned", page)).rejects.toThrow();
	}
	expect(thread.requests).toHaveLength(1);
	await owner.open("another");
	await owner.open("newest");
	expect(owner.viewer.windowVersion("owned", path)).toBeUndefined();
	await expect(owner.viewer.readPage("owned", 0)).rejects.toThrow();
	owner.viewer.reset();
});

it("同一页只读一次，允许乱序翻页，关闭后丢弃所有迟到的数据并闲置释放", async () => {
	const { viewer, open, errors } = setup();
	const { thread, path } = await open("active");
	vi.advanceTimersByTime(60_000);
	expect(thread.terminated).toBe(false);
	const first = viewer.readPage("active", 0);
	const repeated = viewer.readPage("active", 0);
	const next = viewer.readPage("active", 1);
	expect(thread.requests.slice(1)).toEqual([
		expect.objectContaining({ kind: "page", handleId: "active", page: 0 }),
		expect.objectContaining({ kind: "page", handleId: "active", page: 1 }),
	]);
	thread.reply({ requestId: thread.requests[2].requestId, revision: "active", page: fixturePage(1) });
	await expect(next).resolves.toEqual(fixturePage(1));
	thread.reply({ requestId: thread.requests[1].requestId, revision: "active", page: fixturePage(0) });
	await expect(Promise.all([first, repeated])).resolves.toEqual([fixturePage(0), fixturePage(0)]);
	const late = viewer.readPage("active", 2);
	viewer.closeWindow("active");
	viewer.closeWindow("active");
	expect(viewer.windowVersion("active", path)).toBeUndefined();
	await expect(viewer.readPage("active", 1)).rejects.toThrow();
	expect(thread.requests.slice(4)).toEqual([expect.objectContaining({ kind: "close", handleId: "active" })]);
	thread.reply({ requestId: thread.requests[4].requestId, revision: "active" });
	thread.reply({ requestId: thread.requests[3].requestId, revision: "active", page: fixturePage(2) });
	await expect(late).rejects.toThrow();
	vi.advanceTimersByTime(60_000);
	expect(thread.terminated).toBe(true);
	expect(errors).toEqual([]);
});

it("详情限定在活跃句柄内，关闭后不接收已在途的工具正文", async () => {
	const { viewer, open } = setup();
	const { thread } = await open("reading");
	await expect(viewer.readToolText("foreign", "tool-1")).rejects.toThrow();
	const content = viewer.readToolText("reading", "tool-1");
	expect(thread.requests[1]).toMatchObject({ kind: "detail", handleId: "reading", toolCallId: "tool-1" });
	thread.reply({ requestId: thread.requests[1].requestId, revision: "reading", text: "正文" });
	await expect(content).resolves.toBe("正文");
	const pending = viewer.readToolText("reading", "tool-2");
	viewer.closeWindow("reading");
	thread.reply({ requestId: thread.requests[3].requestId, revision: "reading" });
	thread.reply({ requestId: thread.requests[2].requestId, revision: "reading", text: "迟到的正文" });
	await expect(pending).rejects.toThrow();
	await expect(viewer.readToolText("reading", "tool-1")).rejects.toThrow();
	viewer.reset();
});

it("错误页和读取失败均释放同页请求，允许在同一线程内重试", async () => {
	const { viewer, open } = setup();
	const { thread } = await open("retry");
	const wrong = viewer.readPage("retry", 1);
	thread.reply({ requestId: thread.requests[1].requestId, revision: "retry", page: fixturePage(2) });
	await expect(wrong).rejects.toThrow();
	const failed = viewer.readPage("retry", 1);
	thread.reply({ requestId: thread.requests[2].requestId, error: "index expired" });
	await expect(failed).rejects.toThrow("index expired");
	const retried = viewer.readPage("retry", 1);
	thread.reply({ requestId: thread.requests[3].requestId, revision: "retry", page: fixturePage(1) });
	await expect(retried).resolves.toEqual(fixturePage(1));
	viewer.reset();
});

it("有界并发允许同页合并，工作线程失败作废旧句柄，重启后不接收旧线程响应", async () => {
	const { viewer, open } = setup();
	const { thread, path } = await open("old");
	const outstanding = [0, 1, 2, 3, 1].map((page) => viewer.readPage("old", page));
	await expect(viewer.readPage("old", 4)).rejects.toThrow(/pending/);
	expect(thread.requests).toHaveLength(5);
	thread.emit("error", new Error("worker unavailable"));
	await Promise.all(outstanding.map((read) => expect(read).rejects.toThrow("worker unavailable")));
	expect(viewer.windowVersion("old", path)).toBeUndefined();
	await expect(viewer.readPage("old", 1)).rejects.toThrow();
	const { thread: replacement } = await open("new");
	const result = viewer.readPage("new", 1);
	const { requestId } = replacement.requests[1];
	thread.reply({ requestId, revision: "old", page: fixturePage(0) });
	replacement.reply({ requestId, revision: "new", page: fixturePage(1) });
	await expect(result).resolves.toEqual(fixturePage(1));
	viewer.reset();
});

it.each(["reset", "exit"])("打开回包后主进程续执行前 %s 不得复活已失效的句柄", async (mode) => {
	const { beginOpen, viewer } = setup();
	const { response, thread, path, deliver } = beginOpen("expired");
	deliver();
	if (mode === "reset") viewer.reset();
	else thread.emit("exit", 1);
	const opened = await response;
	expect(viewer.windowVersion("expired", path)).toBeUndefined();
	expect(opened).toBeUndefined();
	await expect(viewer.readPage("expired", 0)).rejects.toThrow();
});

it("首次打开和订阅仅透传本会话待办，清空或损坏时仍交付历史", async () => {
	const { viewer, threads, watcher, errors } = setup();
	const history = fixturePage(1).history;
	const todo = { id: 1, content: "仅子会话可见", status: "pending" as const };
	const opening = viewer.open("child");
	const thread = threads[0];
	thread.reply({ requestId: thread.requests[0].requestId, history, revision: "1", todoItems: [todo] });
	await expect(opening).resolves.toEqual({ history, todoItems: [todo] });
	const events: unknown[] = [];
	viewer.subscribe("child", (_key, snapshot) => events.push(snapshot));
	const done = { ...todo, status: "done" as const };
	for (const change of [{ todoItems: [done] }, {}, { todoReadFailed: true as const }]) {
		watcher.emit("change");
		vi.advanceTimersByTime(80);
		const { requestId } = thread.requests[thread.requests.length - 1];
		thread.reply({ requestId, history, revision: String(requestId), ...change });
		await vi.advanceTimersByTimeAsync(0);
	}
	expect(events).toEqual([{ history, todoItems: [done] }, { history }, { history }]);
	expect(errors).toEqual([expect.objectContaining({ name: "ViewerTodoReadError" })]);
	viewer.reset();
});

it("coalesces writes during a read, skips duplicate snapshots and drops replies after unsubscribe", async () => {
	const { viewer, watcher, threads, errors } = setup();
	const events: unknown[] = [];
	const id = viewer.subscribe("watched", (key, snapshot) => events.push({ key, snapshot }));
	expect(threads).toHaveLength(0);
	watcher.emit("change");
	watcher.emit("change");
	vi.advanceTimersByTime(80);
	const thread = threads[0];
	watcher.emit("change");
	watcher.emit("change");
	vi.advanceTimersByTime(1_000);
	expect(thread.requests).toHaveLength(1);
	thread.emit("message", { requestId: thread.requests[0].requestId, history: [], revision: "first" });
	await vi.advanceTimersByTimeAsync(80);
	expect(events).toEqual([{ key: id, snapshot: { history: [] } }]);
	expect(thread.requests).toHaveLength(2);
	expect(thread.requests[1]).toMatchObject({ path: "watched", previousRevision: "first" });
	thread.emit("message", { requestId: thread.requests[1].requestId, revision: "first" });
	await vi.advanceTimersByTimeAsync(60_000);
	expect(thread.terminated).toBe(false);
	watcher.emit("change");
	vi.advanceTimersByTime(80);
	viewer.unsubscribe(id);
	viewer.unsubscribe(id);
	expect(watcher.listenerCount("change")).toBe(0);
	thread.emit("message", { requestId: thread.requests[2].requestId, history: [], revision: "next" });
	await vi.advanceTimersByTimeAsync(60_000);
	expect(events).toEqual([{ key: id, snapshot: { history: [] } }]);
	expect(errors).toEqual([]);
	expect(thread.terminated).toBe(true);
});

it("cancels the pending refresh on reload and isolates new reads from stale replies", async () => {
	const { viewer, watcher, threads } = setup();
	viewer.subscribe("old", vi.fn());
	watcher.emit("change");
	const opening = viewer.open("old");
	viewer.reset();
	await expect(opening).rejects.toThrow(/closed/);
	vi.advanceTimersByTime(80);
	expect(threads).toHaveLength(1);
	expect(threads[0].terminated).toBe(true);
	expect(watcher.listenerCount("change")).toBe(0);
	const next = viewer.open("new");
	const { requestId } = threads[1].requests[0];
	threads[0].emit("message", { requestId, error: "stale reply" });
	threads[1].emit("message", { requestId, revision: "new", history: [] });
	await expect(next).resolves.toEqual({ history: [] });
	viewer.reset();
});

it("rejects all pending reads on worker failure and starts a fresh thread for the next open", async () => {
	const { viewer, threads } = setup();
	const first = viewer.open("one");
	const second = viewer.open("two");
	threads[0].emit("error", new Error("failed to load"));
	await expect(first).rejects.toThrow("failed to load");
	await expect(second).rejects.toThrow("failed to load");
	const retry = viewer.open("one");
	threads[0].emit("exit", 1);
	threads[1].emit("message", { requestId: threads[1].requests[0].requestId, revision: "ok", history: [] });
	await expect(retry).resolves.toEqual({ history: [] });
	vi.advanceTimersByTime(60_000);
	expect(threads[1].terminated).toBe(true);
});
