import type { ToolCallBlock } from "@shared/conversation";
import type { ChatConversationItem } from "@shared/store/chat-atoms";

const names = new WeakMap<ChatConversationItem, readonly string[]>();
export function setPlaceholderTools(item: ChatConversationItem, tools: readonly string[]): void {
	names.set(item, tools);
}
export function placeholderTools(item: ChatConversationItem): readonly string[] | undefined {
	return names.get(item);
}

const toolText = new WeakMap<ToolCallBlock, () => Promise<string>>();
export function registerHistoryToolText(block: ToolCallBlock, load: () => Promise<string>): void {
	toolText.set(block, load);
}
export function historyToolText(block: ToolCallBlock): (() => Promise<string>) | undefined {
	return toolText.get(block);
}

type RangeRequest = (start: number, end: number) => void;
export interface HistoryRowSource {
	dispose?(): void;
	search(query: string): Promise<ReadonlyMap<string, string>>;
	complete(items: readonly ChatConversationItem[]): Promise<readonly ChatConversationItem[]>;
}
const sources = new WeakMap<ChatConversationItem, HistoryRowSource>();
export function setHistorySource(item: ChatConversationItem, source: HistoryRowSource): void {
	sources.set(item, source);
}

export function historySourceOf(items: readonly ChatConversationItem[]): HistoryRowSource | undefined {
	for (const item of items) {
		const source = sources.get(item);
		if (source) return source;
	}
	return undefined;
}

export async function searchHistoryRows(
	messages: readonly ChatConversationItem[],
	query: string,
): Promise<ReadonlyMap<string, string> | undefined> {
	return historySourceOf(messages)?.search(query);
}

const heights = new WeakMap<ChatConversationItem, number>();
const requests = new WeakMap<ChatConversationItem, RangeRequest>();

export function registerHistoryPlaceholder(item: ChatConversationItem, height: number, request: RangeRequest): void {
	heights.set(item, height);
	bindHistoryRow(item, request);
}

export function bindHistoryRow(item: ChatConversationItem, request: RangeRequest): void {
	requests.set(item, request);
}

export function inheritHistorySource(from: ChatConversationItem, to: ChatConversationItem): void {
	const request = requests.get(from);
	const source = sources.get(from);
	if (source && request) {
		setHistorySource(to, source);
		bindHistoryRow(to, request);
	}
}

export function historyPlaceholderHeight(item: ChatConversationItem): number | undefined {
	return heights.get(item);
}

export function requestHistoryRange(
	messages: readonly ChatConversationItem[],
	startIndex: number,
	endIndex: number,
): void {
	for (let i = Math.max(0, startIndex); i <= Math.min(endIndex, messages.length - 1); i++) {
		const request = requests.get(messages[i]);
		if (request) {
			request(startIndex, endIndex);
			return;
		}
	}
}
