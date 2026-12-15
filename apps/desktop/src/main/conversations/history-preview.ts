import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { HistoryEntry } from "@tengen/runtime-core";
import type { DesktopSessionAttachmentSnapshot } from "../../preload/api-types/session.js";

/** 只为当前窗口最近一次交互式打开保留预览；只读查看器不占用这个位置。 */
export class HistoryPreview {
	private generation = 0;
	private pending?: { id: string; history: HistoryEntry[] };
	private expiry?: NodeJS.Timeout;

	clear(): void {
		this.generation++;
		this.pending = undefined;
		clearTimeout(this.expiry);
	}

	async open(
		read: () => Promise<{ history: HistoryEntry[] }>,
	): Promise<{ history: HistoryEntry[]; previewId?: string }> {
		this.clear();
		const generation = this.generation;
		const snapshot = await read();
		if (generation !== this.generation || !snapshot.history.length) return snapshot;
		const id = randomUUID();
		this.pending = { id, history: snapshot.history };
		this.expiry = setTimeout(() => this.clear(), 30_000);
		this.expiry.unref();
		return { ...snapshot, previewId: id };
	}

	/** 订阅与快照已原子取得。仅裁剪传输内容，不再读可变化的 Runtime 状态。 */
	async reconcile(previewId: unknown, history: HistoryEntry[]): Promise<DesktopSessionAttachmentSnapshot> {
		const preview = this.pending;
		if (!preview || previewId !== preview.id) return { history };
		this.clear();
		let deadline = performance.now() + 4;
		let count = 0;
		const limit = Math.min(preview.history.length, history.length);
		while (count < limit && isDeepStrictEqual(preview.history[count], history[count])) {
			count++;
			if (performance.now() >= deadline) {
				await setImmediate();
				deadline = performance.now() + 4;
			}
		}
		return count ? { history: history.slice(count), reusePrefix: { previewId: preview.id, count } } : { history };
	}
}
