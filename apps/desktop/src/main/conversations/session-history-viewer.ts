import { watch } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { HistoryEntry } from "@tengen/runtime-core";
import type { HistoryReadRequest, HistoryReadResponse } from "../session-history-worker.js";

const HOST_DIR = dirname(fileURLToPath(import.meta.url));
type Snapshot = { history: HistoryEntry[] };
type ReadResult = Exclude<HistoryReadResponse, { error: string }>;

/** 每个宿主共享一条只读线程；不让同步 JSONL 解析和历史投影阻塞主进程。 */
export class SessionHistoryViewer {
	private worker?: Worker;
	private idleTimer?: NodeJS.Timeout;
	private sequence = 0;
	private readonly requests = new Map<
		number,
		{ resolve: (result: ReadResult) => void; reject: (error: Error) => void }
	>();
	private readonly subscriptions = new Map<string, () => void>();

	constructor(
		private readonly onWatchError: (error: unknown) => void,
		private readonly spawn = () => new Worker(join(HOST_DIR, "session-history-worker.js")),
		private readonly watchFile = (path: string, changed: () => void) => watch(path, { persistent: false }, changed),
	) {}

	async open(path: string): Promise<Snapshot> {
		const { history } = await this.read(path);
		if (!history) throw new Error("Missing initial history snapshot");
		return { history };
	}

	subscribe(path: string, send: (id: string, snapshot: Snapshot) => void): string {
		const id = `viewer-${++this.sequence}`;
		let revision: string | undefined;
		let timer: NodeJS.Timeout | undefined;
		let reading = false;
		let dirty = false;
		const refresh = async () => {
			timer = undefined;
			reading = true;
			dirty = false;
			try {
				const snapshot = await this.read(path, revision);
				if (this.subscriptions.has(id) && snapshot.history) {
					send(id, { history: snapshot.history });
					revision = snapshot.revision;
				}
			} catch (error) {
				// 文件可能正被替换；保留已有视图，下次通知仍可重试。
				if (this.subscriptions.has(id)) this.onWatchError(error);
			} finally {
				reading = false;
				if (dirty && this.subscriptions.has(id)) schedule();
			}
		};
		// 一次读取未返回前的所有写入合并为一次追读，不让慢快照覆盖较新的结果。
		const schedule = () => {
			if (!this.subscriptions.has(id)) return;
			dirty = true;
			if (!reading && !timer) timer = setTimeout(refresh, 80);
		};
		const watcher = this.watchFile(path, schedule);
		clearTimeout(this.idleTimer);
		watcher.on("error", (error) => {
			this.unsubscribe(id);
			this.onWatchError(error);
		});
		this.subscriptions.set(id, () => {
			clearTimeout(timer);
			watcher.close();
		});
		return id;
	}

	unsubscribe(id: string): void {
		const close = this.subscriptions.get(id);
		this.subscriptions.delete(id);
		close?.();
		this.scheduleIdleStop();
	}

	reset(): void {
		for (const id of this.subscriptions.keys()) this.unsubscribe(id);
		clearTimeout(this.idleTimer);
		const worker = this.worker;
		this.worker = undefined;
		void worker?.terminate();
		this.rejectPending(new Error("Session viewer closed"));
	}

	private read(path: string, previousRevision?: string): Promise<ReadResult> {
		clearTimeout(this.idleTimer);
		const worker = this.getWorker();
		const requestId = ++this.sequence;
		return new Promise<ReadResult>((resolve, reject) => {
			this.requests.set(requestId, { resolve, reject });
			try {
				worker.postMessage({ requestId, path, previousRevision } satisfies HistoryReadRequest);
			} catch (error) {
				this.requests.delete(requestId);
				this.scheduleIdleStop();
				reject(error);
			}
		});
	}

	private getWorker(): Worker {
		if (this.worker) return this.worker;
		const worker = this.spawn();
		this.worker = worker;
		worker.on("message", (result: HistoryReadResponse) => {
			if (worker !== this.worker) return;
			const request = this.requests.get(result.requestId);
			if (!request) return;
			this.requests.delete(result.requestId);
			if ("error" in result) request.reject(new Error(result.error));
			else request.resolve(result);
			this.scheduleIdleStop();
		});
		const fail = (error: Error) => {
			if (worker !== this.worker) return;
			this.worker = undefined;
			this.rejectPending(error);
		};
		worker.on("error", fail);
		worker.on("exit", (code) => fail(new Error(`Session history worker exited (${code})`)));
		worker.unref();
		return worker;
	}

	private rejectPending(error: Error): void {
		for (const request of this.requests.values()) request.reject(error);
		this.requests.clear();
	}

	private scheduleIdleStop(): void {
		if (!this.worker || this.requests.size > 0 || this.subscriptions.size > 0) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			const worker = this.worker;
			this.worker = undefined;
			void worker?.terminate();
		}, 60_000);
		this.idleTimer.unref();
	}
}
