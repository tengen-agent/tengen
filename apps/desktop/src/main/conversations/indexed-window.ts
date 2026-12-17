import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { HistoryEntry } from "@tengen/runtime-core";
import { type IndexedHistory, openIndexedHistory } from "@tengen/runtime-node/conversation";
import {
	conversationAssistantMessageId,
	type HistoryRowDescriptor,
	type HistoryWindowOpen,
	type HistoryWindowPage,
} from "../../shared/history-window.js";

const PAGE_BYTES = 1024 * 1024;
const PAGE_ROWS = 40;
const MAX_OUTLINE_BYTES = 32 * 1024 * 1024;

export interface HistoryPages {
	readonly initial: HistoryWindowOpen;
	read(page: number): Promise<HistoryWindowPage>;
	readToolText(toolCallId: string): Promise<string>;
}

interface Segment {
	start: number;
	end: number;
	bytes: number;
	rows: HistoryRowDescriptor[];
}

/** 只有能独立交给 fullHistoryToChat 的边界才能断页。跨轮重试、旧身份等不明确时沿用完整投影。 */
function independentTurns(index: IndexedHistory): Segment[] | undefined {
	const { records, sizes } = index;
	const turns: Segment[] = [];
	const seen = new Set<string>();
	const ids = new Set<string>();
	let cursor = 0;
	while (cursor < records.length) {
		const start = cursor;
		while (["custom_marker", "prompt_ref_marker", "prompt_attachments_marker"].includes(records[cursor]?.type))
			cursor++;
		const leadingCompaction = records[cursor]?.type === "compaction" ? records[cursor++] : undefined;
		const user = records[cursor++];
		if (leadingCompaction && leadingCompaction.turnId !== user?.turnId) return;
		if (user?.role !== "user" || !user.turnId || !user.entryId || !user.hasTimestamp || seen.has(user.turnId)) return;
		const { turnId } = user;
		seen.add(turnId);
		const tools = new Set<string>();
		const toolNames = new Set<string>();
		let timestamp: number | undefined;
		const usages: NonNullable<HistoryRowDescriptor["usages"]> = [];
		let firstReply: string | undefined;
		let model: HistoryRowDescriptor["model"];
		let height = 84;
		while (cursor < records.length) {
			const record = records[cursor];
			if (
				record.role === "user" ||
				["custom_marker", "prompt_ref_marker", "prompt_attachments_marker"].includes(record.type)
			)
				break;
			if (record.type === "compaction" && record.turnId !== turnId && records[cursor + 1]?.role === "user") break;
			if (record.turnId && record.turnId !== turnId) return;
			if (record.role === "assistant") {
				if (record.turnId !== turnId || !record.entryId) return;
				firstReply ??= record.entryId;
				timestamp ??= record.timestamp;
				for (const name of record.toolNames ?? []) toolNames.add(name);
				model ??= record.model;
				if (record.usage) usages.push(record.usage);
				for (const id of record.toolCallIds ?? []) tools.add(id);
				height += Math.min(1600, Math.ceil(sizes[cursor] / 200) * 18);
			} else if (record.role === "toolResult" || record.type === "tool_timing") {
				if (!record.toolCallId || !tools.has(record.toolCallId)) return;
			} else if (record.type === "compaction") {
				if (record.turnId !== turnId) return;
			} else if (
				record.type === "assistant_turn_timing" ||
				record.type === "turn_file_change_state" ||
				record.type === "error"
			) {
				if (!firstReply) return;
			} else if (record.type !== "turn_file_changes" || !firstReply) return;
			cursor++;
		}
		if (!firstReply && cursor === records.length && !leadingCompaction && records[cursor - 1] === user) {
			// 已持久化用户记录、尚无模型输出：该尾行始终物化，交接时由运行轮次回放接管。
			const bytes = sizes.slice(start, cursor).reduce((sum, size) => sum + size, 0);
			if (bytes > PAGE_BYTES || ids.has(user.messageId ?? user.entryId)) return;
			turns.push({
				start,
				end: cursor,
				bytes,
				rows: [
					{
						kind: "user",
						id: user.messageId ?? user.entryId,
						entryId: user.entryId,
						turnId,
						text: user.userText,
						timestamp: user.timestamp,
						height: 86,
					},
				],
			});
			break;
		}
		if (!firstReply || !model) return;
		const rows: HistoryRowDescriptor[] = [
			{
				kind: "user",
				id: user.messageId ?? user.entryId,
				entryId: user.entryId,
				turnId,
				text: user.userText,
				model,
				timestamp: user.timestamp,
				height: 86,
			},
			{
				kind: "agent",
				id: conversationAssistantMessageId(turnId, 1),
				entryId: firstReply,
				turnId,
				usages,
				timestamp,
				toolNames: [...toolNames],
				height: Math.min(2400, height),
			},
		];
		for (const row of rows) {
			if (ids.has(row.id)) return;
			ids.add(row.id);
		}
		let bytes = 0;
		for (let i = start; i < cursor; i++) bytes += records[i].deferredText ? 512 : sizes[i];
		if (bytes > PAGE_BYTES) return;
		turns.push({ start, end: cursor, bytes, rows });
	}
	return turns;
}

export async function planHistoryPages(index: IndexedHistory): Promise<HistoryPages | undefined> {
	const turns = independentTurns(index);
	if (!turns?.length) return;
	// 从尾部装箱，避免最后一页只剩一个回合；历史导航使用稳定全局行号，不使用页号。
	const segments: Segment[] = [];
	for (let i = turns.length - 1; i >= 0; i--) {
		const turn = turns[i];
		const head = segments.at(-1);
		if (!head || head.rows.length + turn.rows.length > PAGE_ROWS || head.bytes + turn.bytes > PAGE_BYTES) {
			segments.push(turn);
		} else {
			head.start = turn.start;
			head.rows.unshift(...turn.rows);
			head.bytes += turn.bytes;
		}
	}
	const deferred = new Map<string, number>();
	const calls = new Set<string>();
	const results = new Set<string>();
	for (const [i, record] of index.records.entries()) {
		for (const call of record.toolCallIds ?? []) {
			if (calls.has(call)) return;
			calls.add(call);
		}
		if (record.role === "toolResult" && record.toolCallId) {
			if (results.has(record.toolCallId)) return;
			results.add(record.toolCallId);
		}
		if (record.deferredText && record.toolCallId) {
			if (deferred.has(record.toolCallId)) return;
			deferred.set(record.toolCallId, i);
		}
	}
	if (segments.length < 2 && !deferred.size) return;
	segments.reverse();
	let startIndex = 0;
	const pages = segments.map(({ rows, bytes }) => {
		const page = { startIndex, rows, bytes };
		startIndex += rows.length;
		return page;
	});
	// 文件审查器按整个会话汇总变更，不能随滚动淘汰。只提取独立变更记录，保留现有全局统计语义。
	const changes = new Map<string, number>();
	for (const [i, record] of index.records.entries()) {
		if (record.type === "turn_file_changes" && record.turnId) changes.set(record.turnId, i);
	}
	let changeBytes = 0;
	for (const page of pages) {
		for (const [i, row] of page.rows.entries()) {
			if (row.kind !== "agent") continue;
			const position = changes.get(row.turnId);
			if (position === undefined) continue;
			changeBytes += index.sizes[position];
			if (changeBytes > MAX_OUTLINE_BYTES) return;
			const [change] = await index.read(position, position + 1);
			if (change.type !== "turn_file_changes" || change.changes.turnId !== row.turnId) return;
			page.rows[i] = { ...row, turnFileChanges: change.changes };
		}
	}
	if (Buffer.byteLength(JSON.stringify(pages)) > MAX_OUTLINE_BYTES) return;
	const read = async (page: number): Promise<HistoryWindowPage> => {
		if (!Number.isSafeInteger(page) || page < 0 || page >= segments.length)
			throw new RangeError("Invalid history page");
		const { start, end } = segments[page];
		const deferredTools = index.records
			.slice(start, end)
			.flatMap((record) => (record.deferredText && record.toolCallId ? [record.toolCallId] : []));
		return {
			page,
			deferredTools,
			history: await index.read(start, end, { deferToolText: true, allowAppendedSuffix: true }),
		};
	};
	const readToolText = async (toolCallId: string) => {
		const offset = deferred.get(toolCallId);
		if (offset === undefined) throw new Error("Unknown history detail");
		const [entry] = await index.read(offset, offset + 1, { allowAppendedSuffix: true });
		if (
			entry.type !== "message" ||
			entry.message.role !== "toolResult" ||
			entry.message.toolCallId !== toolCallId ||
			entry.message.content.length !== 1 ||
			entry.message.content[0].type !== "text"
		)
			throw new Error("Unexpected history detail");
		return entry.message.content[0].text;
	};
	const { sessionId, journalVersion, documentRevision, activeLeafId } = index;
	const version = { sessionId, journalVersion, documentRevision, activeLeafId };
	return {
		initial: { handleId: randomUUID(), version, pages, tail: await read(pages.length - 1) },
		read,
		readToolText,
	};
}

export async function openHistoryPages(
	path: string,
	cacheDir: string,
	onUnpaged?: (read: () => Promise<HistoryEntry[]>) => void,
): Promise<HistoryPages | undefined> {
	if (!path.endsWith(".conversation.jsonl") || (await stat(path)).size < PAGE_BYTES) return;
	const index = await openIndexedHistory(path, cacheDir);
	if (!index) return;
	const pages = await planHistoryPages(index);
	// 不按轮次切开歧义记录；保留完整可见历史，按原文件身份与摘要校验，不延迟任何工具详情。
	if (!pages) onUnpaged?.(() => index.read(0, index.count));
	return pages;
}
