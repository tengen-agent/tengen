/** 输入草稿 / 历史的纯逻辑（无 jotai、无 DOM），便于单测。 */

export const INPUT_HISTORY_MAX = 50;

export interface SessionInputDraftLike {
	text: string;
	appshot: unknown;
	captures?: readonly unknown[];
	attachedImages?: readonly unknown[];
}

export function newSessionInputDraftKey(cwd: string, spaceId?: string): string {
	return spaceId && spaceId !== "main" ? `new-space:${spaceId}:${cwd}` : `new:${cwd}`;
}

export function isNewSessionInputDraftKey(key: string): boolean {
	return key.startsWith("new:") || key.startsWith("new-space:");
}

export function isSessionInputDraftEmpty(draft: SessionInputDraftLike): boolean {
	return (
		draft.text.trim().length === 0 &&
		draft.appshot === null &&
		!draft.captures?.length &&
		!draft.attachedImages?.length
	);
}

/**
 * 收集侧边栏可展示草稿标记的会话键（与 `sidebarConversationKey` 对齐）：
 * - 普通会话：`conversation:${sessionPath}`（排除尚未落地的新会话页草稿 `new:*`）
 * - 团队会话：`agent-team:${teamSessionId}`
 */
export function collectDraftSessionKeys(
	conversationDrafts: Readonly<Record<string, SessionInputDraftLike>>,
	teamDrafts: Readonly<Record<string, string>>,
): ReadonlySet<string> {
	const keys = new Set<string>();
	for (const [key, draft] of Object.entries(conversationDrafts)) {
		if (isNewSessionInputDraftKey(key)) continue;
		if (!isSessionInputDraftEmpty(draft)) keys.add(`conversation:${key}`);
	}
	for (const [sessionId, text] of Object.entries(teamDrafts)) {
		if (text.trim().length > 0) keys.add(`agent-team:${sessionId}`);
	}
	return keys;
}

export function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
	if (left === right) return true;
	if (left.size !== right.size) return false;
	for (const item of left) {
		if (!right.has(item)) return false;
	}
	return true;
}

/**
 * 追加一条已发送文本。与末条相同则跳过；超出 max 丢最旧。
 */
export function appendInputHistoryEntry(history: readonly string[], text: string, max = INPUT_HISTORY_MAX): string[] {
	const trimmed = text.trim();
	if (!trimmed) return history.length === 0 ? [] : [...history];
	if (history.length > 0 && history[history.length - 1] === trimmed) {
		return [...history];
	}
	const next = [...history, trimmed];
	if (next.length <= max) return next;
	return next.slice(next.length - max);
}
