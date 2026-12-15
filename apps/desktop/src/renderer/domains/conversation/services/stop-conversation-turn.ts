import { i18n } from "@shared/i18n";
import { activeSessionRuntimeIdAtom, conversationFeedAtom, showToast } from "@shared/store/atoms";
import { setTurnStopAtom, type TurnStop, turnStopsAtom } from "@shared/store/message-queue-atoms";
import { getDefaultStore } from "jotai";
import { abortPendingSessionSends } from "./staged-new-session-send";

/** 普通会话的停止入口；准备阶段尚无可保护的回合，仍允许直接取消。 */
export async function stopConversationTurn(): Promise<void> {
	const store = getDefaultStore();
	const runtimeId = store.get(activeSessionRuntimeIdAtom);
	const feed = store.get(conversationFeedAtom);
	const turnId = feed.runtimeId === runtimeId ? feed.activeTurnId : null;
	if (!runtimeId || !turnId) {
		abortPendingSessionSends();
		if (runtimeId) await window.tengen.session.abort(runtimeId);
		return;
	}

	const previous = store.get(turnStopsAtom).get(runtimeId);
	const force = previous?.turnId === turnId;
	if (force && previous.phase === "forcing") return;
	const intent: TurnStop = { turnId, phase: force ? "forcing" : "requesting" };
	// 先同步登记而非等待 IPC；连续两次点击必须立即升级，不依赖 React 重新渲染。
	store.set(setTurnStopAtom, runtimeId, intent);
	const stillPending = () => store.get(turnStopsAtom).get(runtimeId) === intent;
	try {
		if (force) {
			await window.tengen.session.abort(runtimeId, turnId);
			return;
		}
		const result = await window.tengen.session.requestStopAtCheckpoint(runtimeId, turnId);
		if (!stillPending()) return;
		const accepted = result === "requested" || result === "already_requested";
		store.set(setTurnStopAtom, runtimeId, accepted ? { turnId, phase: "waiting" } : undefined);
	} catch (error) {
		if (stillPending()) {
			store.set(setTurnStopAtom, runtimeId, force ? { turnId, phase: "waiting" } : undefined);
			if (
				store.get(activeSessionRuntimeIdAtom) === runtimeId &&
				store.get(conversationFeedAtom).activeTurnId === turnId
			) {
				showToast({ variant: "error", message: i18n.t("chat:sendButton.stopFailed") });
			}
		}
		throw error;
	}
}
