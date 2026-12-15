import {
	createMessageFeedNavigationText,
	type MessageFeedNavigationEntry,
	type MessageFeedNavigationTurn,
} from "@shared/components/message-feed/navigationModel";
import type { ChatConversationItem } from "./types";

export type { RenderedFeedItem as RenderedMessageItem } from "@shared/components/message-feed/visibleItemModel";
export { findTopVisibleItemIndex as findTopVisibleMessageIndex } from "@shared/components/message-feed/visibleItemModel";

function visibleMessageText(message: ChatConversationItem): string {
	if (message.kind === "event") return "";
	if (message.text?.trim()) return message.text;
	if (message.kind === "user") return message.text;
	return message.blocks
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

type NavigationText = ReturnType<typeof createMessageFeedNavigationText>;

/**
 * Feed items are immutable and keep their identity until they change, so while a reply
 * streams only the tail message is projected again instead of the whole transcript.
 */
const navigationTextCache = new WeakMap<ChatConversationItem, NavigationText>();

function navigationTextOf(message: ChatConversationItem): NavigationText {
	const cached = navigationTextCache.get(message);
	if (cached) return cached;
	const text = createMessageFeedNavigationText(visibleMessageText(message));
	navigationTextCache.set(message, text);
	return text;
}

/** Chat adapter: projects the domain message schema into the shared navigation contract. */
export function buildMessageNavigationTurns(messages: readonly ChatConversationItem[]): MessageFeedNavigationTurn[] {
	const turns: MessageFeedNavigationTurn[] = [];
	let entries: MessageFeedNavigationEntry[] = [];

	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const message = messages[messageIndex];
		if (message.kind === "event") continue;

		if (message.kind === "user") {
			// 历史可能从回复开始。保留开头正文供首轮搜索，但不为它单独生成提问刻度。
			if (turns.length > 0) entries = [];
			turns.push({ id: `turn-${message.id}`, turnNumber: turns.length + 1, entries });
		}

		const navigationText = navigationTextOf(message);
		entries.push({
			id: message.id,
			itemIndex: messageIndex,
			preview: navigationText.preview,
			role: message.kind === "user" ? "request" : "response",
			searchText: navigationText.searchText,
			turnNumber: Math.max(1, turns.length),
		});
	}

	return turns;
}
