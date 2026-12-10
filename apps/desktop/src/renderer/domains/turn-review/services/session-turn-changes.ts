import type { ChatConversationItem } from "@shared/store/atoms";
import type { TurnFileChangesRecord } from "@tengen/runtime-core";

export interface SessionTurnChangesEntry {
	/** 1-based ordinal among turns in this session that changed files. */
	readonly turnIndex: number;
	readonly turnId: string;
	readonly messageId: string;
	readonly record: TurnFileChangesRecord;
	readonly isLatest: boolean;
}

/**
 * Resolves the effective `TurnFileChangesRecord` for each assistant turn in a
 * conversation, combining durable history records with live extension updates.
 * When a single turn spans multiple assistant segments, the card attaches only
 * to the final segment of that turn.
 */
export function collectSessionTurnChanges(
	messages: readonly ChatConversationItem[],
	liveByTurnId: Readonly<Record<string, TurnFileChangesRecord>> | undefined,
): {
	readonly turns: readonly SessionTurnChangesEntry[];
	readonly byMessageId: ReadonlyMap<string, SessionTurnChangesEntry>;
	readonly byTurnId: ReadonlyMap<string, SessionTurnChangesEntry>;
} {
	// Identify the last assistant message id per turnId so multi-segment turns only show one card.
	const lastAgentIdByTurnId = new Map<string, string>();
	for (const item of messages) {
		if (item.kind === "agent" && item.turnId) {
			lastAgentIdByTurnId.set(item.turnId, item.id);
		}
	}

	const raw: Array<{ turnId: string; messageId: string; record: TurnFileChangesRecord }> = [];
	const seenTurns = new Set<string>();

	for (const item of messages) {
		if (item.kind !== "agent") continue;
		const turnId = item.turnId;
		if (turnId && lastAgentIdByTurnId.get(turnId) !== item.id) continue;
		const record = item.turnFileChanges ?? (turnId ? liveByTurnId?.[turnId] : undefined);
		if (!record || record.files.length === 0) continue;
		const resolvedTurnId = record.turnId || turnId || item.id;
		if (seenTurns.has(resolvedTurnId)) continue;
		seenTurns.add(resolvedTurnId);
		raw.push({ turnId: resolvedTurnId, messageId: item.id, record });
	}

	const turns: SessionTurnChangesEntry[] = raw.map((entry, index) => ({
		turnIndex: index + 1,
		turnId: entry.turnId,
		messageId: entry.messageId,
		record: entry.record,
		isLatest: index === raw.length - 1,
	}));

	const byMessageId = new Map<string, SessionTurnChangesEntry>();
	const byTurnId = new Map<string, SessionTurnChangesEntry>();
	for (const turn of turns) {
		byMessageId.set(turn.messageId, turn);
		byTurnId.set(turn.turnId, turn);
	}
	return { turns, byMessageId, byTurnId };
}
