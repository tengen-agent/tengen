import { watch } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { SessionHistoryInfo } from "@tengen/runtime-core";
import type {
	HistoryWindowOpen,
	HistoryWindowPage,
	HistoryWindowWire,
	SessionViewerSnapshot,
} from "../../shared/history-window.js";
import { getApplicationCacheService } from "../cache/application-cache-service.js";
import type { HistoryReadRequest, HistoryReadResponse, HistoryWindowQuery } from "../session-history-worker.js";

const HOST_DIR = dirname(fileURLToPath(import.meta.url));
type ReadResult = Exclude<HistoryReadResponse, { error: string }>;

/** 每个宿主共享一条只读线程；不让同步 JSONL 解析和历史投影阻塞主进程。 */
export class SessionHistoryViewer {
	private worker?: Worker;
	private disposed = false;
	private idleTimer?: NodeJS.Timeout;
	private sequence = 0;
	private readonly requests = new Map<
		number,
		{ resolve: (result: ReadResult) => void; reject: (error: Error) => void }
	>();
	private readonly subscriptions = new Map<string, () => void>();
	private readonly windows = new Map<string, { path: string; version: HistoryWindowOpen["version"]; pages: number }>();
	private readonly pendingPages = new Map<string, Promise<HistoryWindowPage>>();

	constructor(
		private readonly onWatchError: (error: unknown) => void,
		private readonly spawn = () => new Worker(join(HOST_DIR, "session-history-worker.js")),
		private readonly watchFile = (path: string, changed: () => void) => watch(path, { persistent: false }, changed),
	) {}

	async readSummary(
		path: string,
		fallbackCwd: string,
		fileModifiedAt: number,
	): Promise<SessionHistoryInfo | undefined> {
		const { summary, summaryReadFailed } = await this.send({ kind: "summary", path, fallbackCwd, fileModifiedAt });
		if (summaryReadFailed) return undefined;
		if (!summary) throw new Error("Missing session summary");
		return summary;
	}

	async openWindow(
		path: string,
		cacheDir = getApplicationCacheService().namespace("conversation-history-index").rootDir,
	): Promise<HistoryWindowWire | undefined> {
		const request = this.send({ kind: "open", path, cacheDir });
		const worker = this.worker;
		const { window } = await request;
		if (!worker || this.worker !== worker) return undefined;
		if (window) {
			clearTimeout(this.idleTimer);
			this.windows.set(window.handleId, {
				path,
				version: window.version,
				pages: "pages" in window ? window.pages.length : window.pageCount,
			});
			if (this.windows.size > 2) this.windows.delete(this.windows.keys().next().value as string);
		}
		return window;
	}

	windowVersion(handleId: string, path: string): HistoryWindowOpen["version"] | undefined {
		const handle = this.windows.get(handleId);
		return handle?.path === path ? handle.version : undefined;
	}

	async readPage(handleId: string, page: number): Promise<HistoryWindowPage> {
		const handle = this.windows.get(handleId);
		if (!handle || !Number.isSafeInteger(page) || page < 0 || page >= handle.pages)
			throw new Error("Invalid history page");
		const key = `${handleId}:${page}`;
		const pending = this.pendingPages.get(key);
		if (pending) return pending;
		if (this.pendingPages.size >= 4) throw new Error("Too many pending history reads");
		const read = this.send({ kind: "page", handleId, page })
			.then((result) => {
				if (this.windows.get(handleId) !== handle || result.page?.page !== page)
					throw new Error("Stale history page");
				return result.page;
			})
			.finally(() => this.pendingPages.delete(key));
		this.pendingPages.set(key, read);
		return read;
	}

	async readToolText(handleId: string, toolCallId: string): Promise<string> {
		const handle = this.windows.get(handleId);
		if (!handle || this.requests.size >= 8) throw new Error("History detail request unavailable");
		const result = await this.send({ kind: "detail", handleId, toolCallId });
		if (this.windows.get(handleId) !== handle || typeof result.text !== "string")
			throw new Error("Stale history detail");
		return result.text;
	}

	closeWindow(handleId: string): void {
		if (this.windows.delete(handleId) && this.worker) {
			void this.send({ kind: "close", handleId }).catch(this.onWatchError);
		}
	}

	async open(path: string, mode?: "preview"): Promise<SessionViewerSnapshot> {
		const snapshot = this.snapshot(await (mode === "preview" ? this.send({ path, preview: true }) : this.read(path)));
		if (!snapshot) throw new Error("Missing initial history snapshot");
		return snapshot;
	}

	private snapshot(result: ReadResult): SessionViewerSnapshot | undefined {
		const { history, todoItems } = result;
		if (!history) return undefined;
		if (result.todoReadFailed) {
			const error = new Error("Failed to read viewer todo snapshot");
			error.name = "ViewerTodoReadError";
			this.onWatchError(error);
		}
		return todoItems?.length ? { history, todoItems } : { history };
	}

	subscribe(path: string, send: (id: string, snapshot: SessionViewerSnapshot) => void): string {
		if (this.disposed) throw new Error("Session viewer closed");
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
				const result = await this.read(path, revision);
				if (!this.subscriptions.has(id)) return;
				const snapshot = this.snapshot(result);
				if (snapshot) {
					send(id, snapshot);
					revision = result.revision;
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

	/** 与渲染窗口刷新用的 reset 不同，宿主释放后在途目录扫描不得再创建线程。 */
	dispose(): void {
		this.disposed = true;
		this.reset();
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
		return this.send({ path, previousRevision });
	}

	private send(input: Omit<HistoryReadRequest, "requestId"> | HistoryWindowQuery): Promise<ReadResult> {
		clearTimeout(this.idleTimer);
		const worker = this.getWorker();
		const requestId = ++this.sequence;
		return new Promise<ReadResult>((resolve, reject) => {
			this.requests.set(requestId, { resolve, reject });
			try {
				worker.postMessage({ requestId, ...input });
			} catch (error) {
				this.requests.delete(requestId);
				this.scheduleIdleStop();
				reject(error);
			}
		});
	}

	private getWorker(): Worker {
		if (this.disposed) throw new Error("Session viewer closed");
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
		this.windows.clear();
		this.pendingPages.clear();
		for (const request of this.requests.values()) request.reject(error);
		this.requests.clear();
	}

	private scheduleIdleStop(): void {
		if (!this.worker || this.requests.size || this.subscriptions.size || this.windows.size) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			const worker = this.worker;
			this.worker = undefined;
			void worker?.terminate();
		}, 60_000);
		this.idleTimer.unref();
	}
}
