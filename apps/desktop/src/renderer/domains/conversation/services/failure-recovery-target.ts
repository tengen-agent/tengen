import type { ChatConversationItem } from "@shared/store/chat-atoms";

/** 同一失败请求可以同时从错误卡片和原消息旁的标记恢复。 */
export interface FailureRecoveryTarget {
	readonly errorBlockId: string;
	readonly promptId: string;
	readonly showPromptMark: boolean;
	readonly action: "resume" | "resend";
}

/** Runtime 只能重试当前上下文，不能用旧卡片或本地操作错误重放上一轮。 */
export function resolveFailureRecoveryTarget(items: readonly ChatConversationItem[]): FailureRecoveryTarget | null {
	const tail = items.at(-1);
	if (tail?.kind !== "agent" || tail.phase === "aborted") return null;
	const failure = tail.blocks.at(-1);
	if (failure?.type !== "error" || failure.localFailure === "operation") return null;
	let replied = false;
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index];
		if (item?.kind === "agent") {
			replied ||= item.blocks.some((block) => block.type !== "error");
		} else if (item?.kind === "user") {
			const ids = { errorBlockId: failure.id, promptId: item.id };
			if (failure.localFailure) {
				return item.deliveryPhase === "failed" && failure.localFailure.failedPromptId === item.id
					? { ...ids, action: "resend", showPromptMark: false }
					: null;
			}
			return item.deliveryPhase === "completed" ? { ...ids, action: "resume", showPromptMark: !replied } : null;
		}
	}
	return null;
}

export function sameFailureRecoveryTarget(
	left: FailureRecoveryTarget | null,
	right: FailureRecoveryTarget | null,
): boolean {
	return (
		left === right ||
		(left?.errorBlockId === right?.errorBlockId &&
			left?.promptId === right?.promptId &&
			left?.action === right?.action &&
			left?.showPromptMark === right?.showPromptMark)
	);
}
