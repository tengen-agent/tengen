import {
	activeSessionAtom,
	batchProjectsAtom,
	chatMessagesAtom,
	conversationFeedAtom,
	isConversationBusyAtom,
} from "@shared/store/atoms";
import { atom, type getDefaultStore } from "jotai";
import { selectAtom } from "jotai/utils";
import type { FailureRecoveryCapability } from "../conversation-view";
import { failedPromptResendAtom } from "../hooks/failed-prompt-resend";
import { dispatchConversationFeed } from "../services/conversation-feed-store";
import {
	type FailureRecoveryTarget,
	resolveFailureRecoveryTarget,
	sameFailureRecoveryTarget,
} from "../services/failure-recovery-target";
import {
	confirmFailedPromptResend,
	findBatchTaskForSession,
	resumeSessionAfterFailure,
} from "../services/resume-after-failure";

// 恢复可能跨越视图卸载和重挂。按 Runtime 共享锁，不能让另一会话等待本次请求。
const pendingByRuntime = atom<ReadonlyMap<string, FailureRecoveryTarget>>(new Map());

export function createSessionFailureRecovery(
	runtimeId: string,
	sessionPath: string,
	store: ReturnType<typeof getDefaultStore>,
): FailureRecoveryCapability {
	const pending = atom((get) => get(pendingByRuntime).get(runtimeId) ?? null);
	const busy = atom(
		(get) =>
			get(isConversationBusyAtom) || findBatchTaskForSession(get(batchProjectsAtom), runtimeId)?.resumable === false,
	);
	const target = selectAtom(
		atom((get) => {
			const active = get(activeSessionAtom);
			if (
				active?.runtimeId !== runtimeId ||
				active.sessionPath !== sessionPath ||
				get(conversationFeedAtom).runtimeId !== runtimeId
			)
				return null;
			const current = resolveFailureRecoveryTarget(get(chatMessagesAtom));
			if (current?.action !== "resend") return current;
			const input = get(failedPromptResendAtom);
			return input?.runtimeId === runtimeId && input.promptId === current.promptId ? current : null;
		}),
		(value) => value,
		sameFailureRecoveryTarget,
	);

	async function resume(expected: FailureRecoveryTarget): Promise<void> {
		// 气泡的确认框可能在切换会话、收到新回复或点击卡片后才返回。
		if (store.get(pending) || store.get(busy) || !sameFailureRecoveryTarget(expected, store.get(target))) return;
		const input = store.get(failedPromptResendAtom);
		store.set(pendingByRuntime, (previous) => new Map(previous).set(runtimeId, expected));
		try {
			if (expected.action === "resend") {
				await input?.resend();
			} else {
				await resumeSessionAfterFailure(runtimeId, store);
			}
		} catch (error) {
			console.error("[session-failure-recovery] recovery rejected:", error);
			if (!sameFailureRecoveryTarget(expected, store.get(target))) return;
			dispatchConversationFeed(
				{
					type: "error.appended",
					runtimeId,
					timestamp: Date.now(),
					message: error instanceof Error ? error.message : String(error),
					...(expected.action === "resend" ? { failedPromptId: expected.promptId } : { requestFailure: true }),
				},
				store,
			);
		} finally {
			store.set(pendingByRuntime, (previous) => {
				const next = new Map(previous);
				next.delete(runtimeId);
				return next;
			});
		}
	}

	return { target, busy, pending, resume, confirmResend: (onConfirm) => confirmFailedPromptResend(onConfirm, store) };
}
