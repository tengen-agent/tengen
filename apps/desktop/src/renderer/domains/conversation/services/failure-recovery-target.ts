import type { ChatConversationItem } from "@shared/store/chat-atoms";

/**
 * Where a conversation offers continuing after its newest request failed:
 * - `error-block`: the reply did work before failing; its error card offers "resume".
 * - `user-message`: the request failed before any reply; the prompt bubble shows a
 *   failed-send mark that runs it again.
 * Both continue through the same Runtime retry, so only one of them is ever offered.
 */
export type FailureRecoveryTarget =
	| { readonly kind: "error-block"; readonly id: string }
	| { readonly kind: "user-message"; readonly id: string };

/**
 * The newest reply must end in an error: anything after it means the conversation
 * already moved on, and a stopped reply carries no error, so it offers nothing.
 * The prompt it answers must have reached the Runtime; a send that never got there
 * has nothing on the Runtime side to run again.
 */
export function resolveFailureRecoveryTarget(items: readonly ChatConversationItem[]): FailureRecoveryTarget | null {
	const tail = items.at(-1);
	if (tail?.kind !== "agent") return null;
	const failure = tail.blocks.at(-1);
	if (failure?.type !== "error") return null;
	let userIndex = items.length - 2;
	while (userIndex >= 0 && items[userIndex]?.kind !== "user") userIndex -= 1;
	const prompt = items[userIndex];
	if (prompt?.kind !== "user" || prompt.deliveryPhase !== "completed") return null;
	const replied = items
		.slice(userIndex + 1)
		.some((item) => item.kind === "agent" && item.blocks.some((block) => block.type !== "error"));
	return replied ? { kind: "error-block", id: failure.id } : { kind: "user-message", id: prompt.id };
}

export function sameFailureRecoveryTarget(
	left: FailureRecoveryTarget | null,
	right: FailureRecoveryTarget | null,
): boolean {
	return left === right || (left?.kind === right?.kind && left?.id === right?.id);
}
