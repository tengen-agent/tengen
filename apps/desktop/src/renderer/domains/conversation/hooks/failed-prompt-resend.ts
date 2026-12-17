import type { ChatErrorDetails } from "@shared/conversation";
import { activeSessionAtom, conversationFeedAtom, isConversationBusyAtom } from "@shared/store/atoms";
import { atom, getDefaultStore } from "jotai";
import { dispatchConversationFeed } from "../services/conversation-feed-store";
import { resolveFailureRecoveryTarget } from "../services/failure-recovery-target";

interface FailedPromptResend {
	readonly runtimeId: string;
	readonly promptId: string;
	readonly resend: () => Promise<void>;
}

export const failedPromptResendAtom = atom<FailedPromptResend | null>(null);

/** 只保存未开启 Turn 的原始投递；队列中的消息另有草稿找回路径。 */
export function reportUndeliveredPrompt(
	runtimeId: string,
	promptId: string | undefined,
	message: string,
	submit: () => Promise<unknown>,
	details?: ChatErrorDetails,
	store = getDefaultStore(),
): void {
	const feed = store.get(conversationFeedAtom);
	if (feed.runtimeId !== runtimeId || store.get(activeSessionAtom)?.runtimeId !== runtimeId) return;
	// IPC 拒绝不能推翻已到达的落盘事件。迟到的错误仍要展示，但不得用下一条消息重发。
	const prompt = promptId ? feed.items.find((item) => item.id === promptId) : undefined;
	const failedId =
		prompt?.kind === "user" && prompt.deliveryPhase === "pending" && !feed.durableIds.has(prompt.id)
			? prompt.id
			: undefined;
	if (failedId) dispatchConversationFeed({ type: "user.failed", runtimeId, id: failedId }, store);
	dispatchConversationFeed(
		{
			type: "error.appended",
			runtimeId,
			failedPromptId: failedId,
			message,
			details,
			timestamp: Date.now(),
		},
		store,
	);
	if (!failedId) return;
	const failure = store.get(conversationFeedAtom).items.at(-1);
	if (failure?.kind !== "agent" || failure.blocks.some((block) => block.type !== "error" || block.turnId)) return;

	// 保证只截掉与本次失败气泡相邻的本地错误，不移除已落盘的历史或后续消息。
	const current = atom((get) => {
		const state = get(conversationFeedAtom);
		if (
			get(activeSessionAtom)?.runtimeId !== runtimeId ||
			state.runtimeId !== runtimeId ||
			state.items.at(-2)?.id !== failedId ||
			state.items.at(-1)?.id !== failure.id ||
			state.durableIds.has(failedId) ||
			state.durableIds.has(failure.id)
		)
			return false;
		const target = resolveFailureRecoveryTarget(state.items);
		return target?.action === "resend" && target.promptId === failedId;
	});
	if (!store.get(current)) return;
	const entry: FailedPromptResend = {
		runtimeId,
		promptId: failedId,
		resend: async () => {
			if (store.get(failedPromptResendAtom) !== entry || !store.get(current) || store.get(isConversationBusyAtom))
				return;
			store.set(failedPromptResendAtom, null);
			dispatchConversationFeed({ type: "items.truncated", runtimeId, fromId: failure.id }, store);
			dispatchConversationFeed(
				{ type: "user.updated", runtimeId, id: failedId, patch: { deliveryPhase: "pending" } },
				store,
			);
			await submit();
		},
	};
	// 快照含附件与插件上下文。离开当前失败或有新消息时立即释放，不依赖卡片是否挂载。
	const valid = atom((get) => get(failedPromptResendAtom) === entry && get(current));
	store.set(failedPromptResendAtom, entry);
	const dispose = store.sub(valid, () => {
		if (store.get(valid)) return;
		dispose();
		if (store.get(failedPromptResendAtom) === entry) store.set(failedPromptResendAtom, null);
	});
}
