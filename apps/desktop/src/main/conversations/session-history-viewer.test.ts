import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import type { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import type { HistoryReadRequest } from "../session-history-worker.js";
import { SessionHistoryViewer } from "./session-history-viewer.js";

class Thread extends EventEmitter {
	readonly requests: HistoryReadRequest[] = [];
	postMessage(request: HistoryReadRequest): void {
		this.requests.push(request);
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
	return { threads, viewer, watcher, errors };
}

afterEach(() => vi.useRealTimers());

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
