import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import type { ChatConversationItem } from "@shared/store/chat-atoms";
import type { HistoryWindowOpen, HistoryWindowPage } from "../../../../shared/history-window";
import { fullHistoryToChat } from "./chat-service";
import {
	bindHistoryRow,
	type HistoryRowSource,
	historyPlaceholderHeight,
	historyToolText,
	registerHistoryPlaceholder,
	registerHistoryToolText,
	setHistorySource,
	setPlaceholderTools,
} from "./history-window-view";

type Item = ChatConversationItem;
interface WindowActions {
	read(handleId: string, page: number): Promise<HistoryWindowPage>;
	readTool(handleId: string, toolCallId: string): Promise<string>;
	close(handleId: string): Promise<void>;
	replace(replacements: ReadonlyMap<Item, Item>): void;
	failed(error: unknown): void;
}

/** 一个句柄只描述一个磁盘世代。始终固定尾页，另保留视口及其相邻页，绝不把淘汰当作删除。 */
export class HistoryWindowController implements HistoryRowSource {
	readonly handleId: string;
	private readonly pages: HistoryWindowOpen["pages"];
	private readonly placeholders: Item[] = [];
	private readonly resident = new Map<number, Item[]>();
	private readonly owners = new Map<string, number>();
	private wanted = new Set<number>();
	private loading = false;
	private disposed = false;
	private queryGeneration = 0;
	private range = "";

	constructor(
		opened: HistoryWindowOpen,
		private readonly actions: WindowActions,
	) {
		this.handleId = opened.handleId;
		this.pages = opened.pages;
		for (const [page, descriptor] of this.pages.entries()) {
			if (descriptor.startIndex !== this.placeholders.length) throw new Error("Non-contiguous history window");
			for (const row of descriptor.rows) {
				const { id, entryId, turnId, timestamp } = row;
				const item =
					row.kind === "user"
						? createConversationUserMessage({
								id,
								entryId,
								turnId,
								timestamp,
								text: row.text ?? "",
								model: row.model,
							})
						: createConversationAgentMessage({
								id,
								entryId,
								turnId,
								timestamp,
								blocks: [],
								usages: row.usages,
								turnFileChanges: row.turnFileChanges,
							});
				if (row.toolNames?.length) setPlaceholderTools(item, row.toolNames);
				registerHistoryPlaceholder(item, row.height, this.request);
				setHistorySource(item, this);
				this.placeholders.push(item);
				this.owners.set(id, page);
			}
		}
		const tail = this.pages.length - 1;
		this.resident.set(tail, this.project(tail, opened.tail));
	}

	items(): Item[] {
		const items = this.placeholders.slice();
		for (const [page, rows] of this.resident) {
			for (const [i, row] of rows.entries()) items[this.pages[page].startIndex + i] = row;
		}
		return items;
	}

	private project(page: number, data: HistoryWindowPage): Item[] {
		const rows = fullHistoryToChat(data.history);
		const expected = this.pages[page].rows;
		if (
			data.page !== page ||
			rows.length !== expected.length ||
			rows.some(
				(item, i) =>
					item.id !== expected[i].id || item.kind !== expected[i].kind || item.entryId !== expected[i].entryId,
			)
		) {
			throw new Error("History projection does not match the indexed page");
		}
		const deferred = new Set(data.deferredTools);
		for (const row of rows) {
			if (row.kind === "agent" && deferred.size) {
				for (const block of row.blocks) {
					if (block.type !== "tool_call" || !deferred.delete(block.toolCallId)) continue;
					registerHistoryToolText(block, async () => {
						if (this.disposed) throw new Error("History window closed");
						return this.actions.readTool(this.handleId, block.toolCallId);
					});
				}
			}
			bindHistoryRow(row, this.request);
			setHistorySource(row, this);
		}
		if (deferred.size) throw new Error("Unmatched deferred tool result");
		return rows;
	}

	private async read(page: number): Promise<Item[]> {
		if (this.disposed) throw new Error("History window closed");
		const cached = this.resident.get(page);
		if (cached) return cached;
		const data = await this.actions.read(this.handleId, page);
		if (this.disposed) throw new Error("History window closed");
		return this.project(page, data);
	}

	private readonly request = (start: number, end: number): void => {
		if (this.disposed) return;
		const first = this.owners.get(this.placeholders[Math.max(0, start)]?.id);
		const last = this.owners.get(this.placeholders[Math.min(end, this.placeholders.length - 1)]?.id);
		if (first === undefined || last === undefined || this.range === `${first}:${last}`) return;
		this.range = `${first}:${last}`;
		const target = new Set<number>();
		for (let page = first; page <= last; page++) target.add(page);
		if (first > 0) target.add(first - 1);
		if (last + 1 < this.pages.length) target.add(last + 1);
		target.add(this.pages.length - 1);
		this.wanted = target;
		// Virtuoso 回调中不写 React 状态；同一轮连续定位只服务最后的目的地。
		if (!this.loading) {
			this.loading = true;
			queueMicrotask(() => void this.fill());
		}
	};

	private async fill(): Promise<void> {
		try {
			while (!this.disposed) {
				const next = [...this.wanted].find((page) => !this.resident.has(page));
				const loaded = next === undefined ? undefined : await this.read(next);
				if (this.disposed) return;
				const replacements = new Map<Item, Item>();
				if (next !== undefined && loaded && this.wanted.has(next)) {
					this.resident.set(next, loaded);
					for (const [i, item] of loaded.entries())
						replacements.set(this.placeholders[this.pages[next].startIndex + i], item);
				}
				for (const [page, rows] of this.resident) {
					if (this.wanted.has(page)) continue;
					this.resident.delete(page);
					for (const [i, item] of rows.entries())
						replacements.set(item, this.placeholders[this.pages[page].startIndex + i]);
				}
				if (replacements.size) this.actions.replace(replacements);
				if (next === undefined) return;
			}
		} catch (error) {
			if (!this.disposed) {
				this.range = "";
				this.actions.failed(error);
			}
		} finally {
			this.loading = false;
		}
	}

	async search(query: string): Promise<ReadonlyMap<string, string>> {
		const generation = ++this.queryGeneration;
		const matches = new Map<string, string>();
		const normalized = (text: string) => text.replace(/\s+/g, " ").trim().toLocaleLowerCase();
		const needle = normalized(query);
		if (!needle) return matches;
		for (let page = 0; page < this.pages.length; page++) {
			const rows = await this.read(page);
			if (generation !== this.queryGeneration) return new Map();
			for (const row of rows) {
				if (row.kind !== "event" && row.text && normalized(row.text).includes(needle))
					matches.set(row.id, row.text.slice(0, 256));
			}
		}
		return matches;
	}

	/** 只为用户明确请求的完整导出物化所有页面，不更改当前阅读窗口。 */
	async complete(items: readonly Item[]): Promise<readonly Item[]> {
		const result = items.slice();
		const needed = new Map<number, number[]>();
		for (const [index, item] of items.entries()) {
			const page = this.owners.get(item.id);
			if (page === undefined || historyPlaceholderHeight(item) === undefined) continue;
			const slots = needed.get(page) ?? [];
			slots.push(index);
			needed.set(page, slots);
		}
		for (const [page, slots] of needed) {
			const rows = new Map((await this.read(page)).map((item) => [item.id, item]));
			for (const index of slots) {
				const row = rows.get(items[index].id);
				if (!row) throw new Error("Missing indexed history row");
				result[index] = row;
			}
		}
		for (const [index, row] of result.entries()) {
			if (row.kind !== "agent") continue;
			let blocks: typeof row.blocks | undefined;
			for (const [i, block] of row.blocks.entries()) {
				if (block.type !== "tool_call") continue;
				const load = historyToolText(block);
				if (!load) continue;
				blocks ??= row.blocks.slice();
				blocks[i] = { ...block, result: await load() };
			}
			if (blocks) result[index] = { ...row, blocks };
		}
		return result;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.resident.clear();
		this.owners.clear();
		this.placeholders.length = 0;
		void this.actions.close(this.handleId).catch((error) => console.warn("History window close failed", error));
	}
}
