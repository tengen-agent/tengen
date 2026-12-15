import { activeSessionAtom, conversationFeedAtom } from "@shared/store/chat-atoms";
import { pluginToolCallSlotsAtom } from "@shared/store/plugin-atoms";
import { getDefaultStore } from "jotai";
import { unpackHistoryWindow } from "../../../../shared/history-window";
import { fullHistoryToChat, getOpenSessionToken } from "./chat-service";
import { dispatchConversationFeed, nextConversationHistoryRevision } from "./conversation-feed-store";
import { HistoryWindowController } from "./history-window-controller";
import { historySourceOf } from "./history-window-view";

/** 历史读取按打开令牌隔离。过期页只释放自己的句柄，不触发其他会话的回退。 */
export async function tryHistoryWindow(path: string, runtimeId?: string): Promise<HistoryWindowController | undefined> {
	const session = window.tengen.session;
	if (!session.openHistoryWindow || !path.endsWith(".conversation.jsonl")) return;
	const token = getOpenSessionToken();
	const store = getDefaultStore();
	const close = (id: string) => session.closeHistoryWindow(id);
	if (store.get(pluginToolCallSlotsAtom).some((slot) => ["read", "glob", "grep", "dir_tree"].includes(slot.toolName)))
		return;
	let handle: string | undefined;
	try {
		const wire = await session.openHistoryWindow(path, runtimeId);
		if (!wire) return;
		handle = wire.handleId;
		const snapshot = await unpackHistoryWindow(wire);
		if (token !== getOpenSessionToken()) {
			await close(handle);
			return;
		}
		const controller = new HistoryWindowController(snapshot, {
			read: (id, page) => session.readHistoryPage(id, page),
			readTool: (id, tool) => session.readHistoryToolText(id, tool),
			close,
			replace: (replacements) => {
				if (token === getOpenSessionToken()) dispatchConversationFeed({ type: "history.page", replacements });
			},
			failed: (error) => {
				if (
					token !== getOpenSessionToken() ||
					historySourceOf(store.get(conversationFeedAtom).items) !== controller
				)
					return;
				console.warn("[history-window] page no longer available; restoring canonical history", error);
				const runtime = store.get(activeSessionAtom)?.runtimeId;
				const revision = nextConversationHistoryRevision();
				const history = runtime
					? session.getFullHistory(runtime)
					: session.openViewer(path).then((result) => result.history);
				void history
					.then((entries) => {
						if (
							token !== getOpenSessionToken() ||
							historySourceOf(store.get(conversationFeedAtom).items) !== controller
						)
							return;
						dispatchConversationFeed({
							type: "history.loaded",
							runtimeId: runtime,
							revision,
							items: fullHistoryToChat(entries),
						});
					})
					.catch((failure) => {
						if (token === getOpenSessionToken())
							dispatchConversationFeed({
								type: "error.appended",
								runtimeId: runtime,
								message: String(failure),
								timestamp: Date.now(),
							});
					});
			},
		});
		return controller;
	} catch (error) {
		console.warn("[history-window] cannot use indexed history; using complete history", error);
		if (handle)
			await close(handle).catch((reason) => console.warn("[history-window] failed to close preview", reason));
		return undefined;
	}
}

export async function readDurableItems(runtimeId: string) {
	const store = getDefaultStore();
	const active = store.get(activeSessionAtom);
	if (active?.runtimeId === runtimeId && active.sessionPath && !store.get(conversationFeedAtom).activeTurnId) {
		const indexed = await tryHistoryWindow(active.sessionPath, runtimeId);
		if (indexed) return indexed.items();
	}
	return fullHistoryToChat(await window.tengen.session.getFullHistory(runtimeId));
}
