import type { Message } from "@tengen/ai";
import type {
	AssistantTurnTiming,
	HistoryEntry,
	HistoryMessageBranch,
	PromptAttachmentRef,
	PromptResourceRef,
} from "../contracts.js";
import { type RuntimeFailureDetails, type RuntimeFailureOrigin, readFailureDiagnostics } from "../failure-contract.js";
import { parseToolTiming, TOOL_TIMING_TYPE } from "../tool-timing.js";
import {
	parseTurnFileChangeStateData,
	parseTurnFileChangesData,
	TURN_FILE_CHANGE_STATE_CUSTOM_TYPE,
	TURN_FILE_CHANGES_CUSTOM_TYPE,
} from "../turn-file-changes.js";
import type {
	ConversationDocument,
	ConversationDocumentCustomEntry,
	ConversationDocumentCustomMessageEntry,
	ConversationDocumentEntry,
} from "./document.js";

const ASSISTANT_TURN_TIMING_TYPE = "tengen.assistant_turn_timing";
const PROMPT_RESOURCE_REFERENCE_TYPE = "prompt_resource_reference";
const PROMPT_ATTACHMENT_CONTEXT_TYPE = "prompt_attachment_context";
const PROMPT_ATTACHMENT_REFERENCE_TYPE = "prompt_attachment_reference";
const PROMPT_REJECTED_TYPE = "prompt_rejected";
const TURN_FAILED_TYPE = "turn_failed";

function indexEntries(document: ConversationDocument): Map<string, ConversationDocumentEntry> {
	const byId = new Map<string, ConversationDocumentEntry>();
	for (const entry of document.entries) byId.set(entry.id, entry);
	return byId;
}

function collectBranch(
	leafId: string | null,
	byId: ReadonlyMap<string, ConversationDocumentEntry>,
): ConversationDocumentEntry[] {
	const branch: ConversationDocumentEntry[] = [];
	let current = leafId ? byId.get(leafId) : undefined;
	while (current) {
		branch.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	return branch.reverse();
}

export function selectConversationDocumentBranch(document: ConversationDocument): ConversationDocumentEntry[] {
	return collectBranch(document.activeLeafId, indexEntries(document));
}

export function projectConversationDocumentHistory(document: ConversationDocument): HistoryEntry[] {
	const byId = indexEntries(document);
	const branch = collectBranch(document.activeLeafId, byId);
	// 单链上不存在其他版本，无需再为每条用户消息分配候选组。
	const versions =
		branch.length === 0 || branch.length === document.entries.length ? undefined : indexUserVersions(document, byId);
	const history: HistoryEntry[] = [];

	for (const entry of branch) {
		if (entry.type === "message") {
			if (entry.origin?.kind === "continuation") continue;
			if (!isHistoryMessage(entry.message)) continue;
			const historyEntry: HistoryEntry = {
				type: "message",
				entryId: entry.id,
				parentId: entry.parentId,
				...(entry.kind !== undefined || entry.turnId ? { turnId: entry.turnId } : {}),
				...(entry.kind === undefined && entry.messageId ? { messageId: entry.messageId } : {}),
				message: entry.message,
			};
			if (entry.message.role === "user") {
				historyEntry.branch = buildUserBranch(entry, versions?.get(entry.id));
			}
			history.push(historyEntry);
			continue;
		}
		if (entry.type === "compaction") {
			history.push({
				type: "compaction",
				entryId: entry.id,
				summary: entry.summary,
				tokensBefore: entry.tokensBefore,
				...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
				timestamp: entry.timestamp,
			});
			continue;
		}
		if (entry.type === "custom") {
			if (entry.customType === ASSISTANT_TURN_TIMING_TYPE) {
				const timing = parseAssistantTurnTiming(entry);
				if (timing) history.push({ type: "assistant_turn_timing", timing, timestamp: entry.timestamp });
				continue;
			}
			if (entry.customType === TURN_FILE_CHANGES_CUSTOM_TYPE) {
				const changes = parseTurnFileChangesData(entry.data);
				if (changes) history.push({ type: "turn_file_changes", changes, timestamp: entry.timestamp });
				continue;
			}
			if (entry.customType === TURN_FILE_CHANGE_STATE_CUSTOM_TYPE) {
				const state = parseTurnFileChangeStateData(entry.data);
				if (state) history.push({ type: "turn_file_change_state", state, timestamp: entry.timestamp });
				continue;
			}
			if (entry.customType === PROMPT_REJECTED_TYPE) {
				appendPromptRejectedHistory(history, entry);
				continue;
			}
			if (entry.customType === TURN_FAILED_TYPE) appendTurnFailedHistory(history, entry);
			continue;
		}
		if (entry.type === "custom_message" && entry.customType === TOOL_TIMING_TYPE) {
			const parent = entry.parentId ? byId.get(entry.parentId) : undefined;
			if (parent?.type !== "message" || entry.modelVisible !== false || entry.display) continue;
			const timing = parseToolTiming(entry.details, parent.message);
			if (timing)
				history.push({ type: "tool_timing", ...timing, phases: [...timing.phases], timestamp: entry.timestamp });
			continue;
		}
		if (entry.type === "custom_message") appendCustomMessageHistory(history, entry);
		if (entry.type === "tool_timing") {
			history.push({
				type: "tool_timing",
				toolCallId: entry.toolCallId,
				toolName: entry.toolName,
				startedAt: entry.startedAt,
				durationMs: entry.durationMs,
				phases: [...entry.phases],
				timestamp: entry.timestamp,
			});
		}
	}
	return history;
}

function isHistoryMessage(value: unknown): value is Message {
	if (!isRecord(value)) return false;
	return value.role === "user" || value.role === "assistant" || value.role === "toolResult";
}

function isVisibleUserMessageEntry(
	entry: ConversationDocumentEntry,
): entry is ConversationDocumentEntry & { readonly type: "message"; readonly message: Message & { role: "user" } } {
	return (
		entry.type === "message" &&
		entry.origin?.kind !== "continuation" &&
		isRecord(entry.message) &&
		entry.message.role === "user"
	);
}

function isTransparentTreeEntry(entry: ConversationDocumentEntry): boolean {
	if (entry.type === "message") {
		if (!isRecord(entry.message)) return true;
		return entry.message.role !== "user" && entry.message.role !== "assistant" && entry.message.role !== "toolResult";
	}
	return entry.type !== "compaction";
}

function structuralParentId(
	entry: ConversationDocumentEntry,
	byId: ReadonlyMap<string, ConversationDocumentEntry>,
	transparentParents: Map<string, string | null>,
): string | null {
	let currentId = entry.parentId;
	const path: string[] = [];
	while (currentId) {
		const cached = transparentParents.get(currentId);
		if (cached !== undefined) {
			currentId = cached;
			break;
		}
		const parent = byId.get(currentId);
		if (!parent || !isTransparentTreeEntry(parent)) break;
		path.push(currentId);
		currentId = parent.parentId;
	}
	// 多个编辑版本可能共享一条很长的元数据路径，每条透明边只向上遍历一次。
	const parentId = currentId || null;
	for (const id of path) transparentParents.set(id, parentId);
	return parentId;
}

function indexUserVersions(
	document: ConversationDocument,
	byId: ReadonlyMap<string, ConversationDocumentEntry>,
): Map<string, ConversationDocumentEntry[]> {
	const transparentParents = new Map<string, string | null>();
	const groups = new Map<string | null, ConversationDocumentEntry[]>();
	const versions = new Map<string, ConversationDocumentEntry[]>();
	for (const entry of document.entries) {
		if (!isVisibleUserMessageEntry(entry)) continue;
		const parentId = structuralParentId(entry, byId, transparentParents);
		const candidates = groups.get(parentId);
		if (candidates) candidates.push(entry);
		else groups.set(parentId, [entry]);
	}
	for (const candidates of groups.values()) {
		if (candidates.length > 1) {
			for (const candidate of candidates) versions.set(candidate.id, candidates);
		}
	}
	return versions;
}

function buildUserBranch(
	entry: ConversationDocumentEntry,
	candidates: readonly ConversationDocumentEntry[] | undefined,
): HistoryMessageBranch {
	if (!candidates) return { siblings: [entry.id], index: 0 };
	// 用户消息自身是非透明节点。同一结构父级下的用户消息不可能互为祖先，
	// 在活动路径上至多命中其中一个；仅对这组候选做直接兄弟优先和时间排序。
	const directSiblings = candidates.filter((candidate) => candidate.parentId === entry.parentId);
	const versions = directSiblings.length > 1 ? directSiblings : candidates;
	const siblings = versions
		.map(({ id, timestamp }) => ({ id, time: Date.parse(timestamp) }))
		.sort((left, right) => left.time - right.time)
		.map(({ id }) => id);
	return { siblings, index: siblings.indexOf(entry.id) };
}

function parseAssistantTurnTiming(entry: ConversationDocumentCustomEntry): AssistantTurnTiming | undefined {
	if (!isRecord(entry.data)) return undefined;
	const { startedAt, endedAt, durationMs } = entry.data;
	if (![startedAt, endedAt, durationMs].every((value) => typeof value === "number" && Number.isFinite(value))) {
		return undefined;
	}
	return { startedAt: startedAt as number, endedAt: endedAt as number, durationMs: durationMs as number };
}

function appendPromptRejectedHistory(history: HistoryEntry[], entry: ConversationDocumentCustomEntry): void {
	if (!isRecord(entry.data)) return;
	const text = typeof entry.data.text === "string" ? entry.data.text.trim() : "";
	const message = typeof entry.data.error === "string" ? entry.data.error.trim() : "";
	if (text) {
		history.push({
			type: "message",
			message: { role: "user", content: text, timestamp: new Date(entry.timestamp).getTime() },
		});
	}
	if (message) history.push({ type: "error", entryId: entry.id, message, timestamp: entry.timestamp });
}

function appendTurnFailedHistory(history: HistoryEntry[], entry: ConversationDocumentCustomEntry): void {
	if (!isRecord(entry.data) || !isRecord(entry.data.error)) return;
	const message = typeof entry.data.error.message === "string" ? entry.data.error.message.trim() : "";
	if (!message) return;
	const code = typeof entry.data.error.code === "string" ? entry.data.error.code : undefined;
	const retryable = typeof entry.data.error.retryable === "boolean" ? entry.data.error.retryable : undefined;
	const origin = parseFailureOrigin(entry.data.error.origin);
	const details = parseFailureDetails(entry.data.error.details);
	const turnId = typeof entry.data.turnId === "string" ? entry.data.turnId : undefined;
	history.push({
		type: "error",
		entryId: entry.id,
		code,
		...(retryable === undefined ? {} : { retryable }),
		...(origin === undefined ? {} : { origin }),
		...(details === undefined ? {} : { details }),
		message,
		timestamp: entry.timestamp,
		...(turnId ? { turnId } : {}),
	});
}

function parseFailureOrigin(value: unknown): RuntimeFailureOrigin | undefined {
	if (value === "runtime" || value === "provider" || value === "tool" || value === "extension") return value;
	// Historical/product-owned origins are normalized at the persistence boundary
	// instead of becoming permanent Runtime vocabulary.
	return typeof value === "string" && value.trim().length > 0 ? "extension" : undefined;
}

function parseFailureDetails(value: unknown): RuntimeFailureDetails | undefined {
	if (!isRecord(value)) return undefined;
	const details: { -readonly [K in keyof RuntimeFailureDetails]: RuntimeFailureDetails[K] } =
		readFailureDiagnostics(value);
	if (typeof value.statusCode === "number" && Number.isFinite(value.statusCode)) details.statusCode = value.statusCode;
	if (typeof value.provider === "string" && value.provider.trim()) details.provider = value.provider.trim();
	if (typeof value.modelId === "string" && value.modelId.trim()) details.modelId = value.modelId.trim();
	if (typeof value.requestId === "string" && value.requestId.trim()) details.requestId = value.requestId.trim();
	if (typeof value.providerCode === "string" && value.providerCode.trim())
		details.providerCode = value.providerCode.trim();
	if (
		value.phase === "resolve" ||
		value.phase === "request" ||
		value.phase === "response" ||
		value.phase === "stream" ||
		value.phase === "decode"
	) {
		details.phase = value.phase;
	}
	if (typeof value.retryAfterMs === "number" && Number.isFinite(value.retryAfterMs))
		details.retryAfterMs = value.retryAfterMs;
	return Object.keys(details).length > 0 ? details : undefined;
}

function appendCustomMessageHistory(history: HistoryEntry[], entry: ConversationDocumentCustomMessageEntry): void {
	if (entry.customType === PROMPT_RESOURCE_REFERENCE_TYPE) {
		const promptRef = parsePromptResourceRef(entry);
		if (promptRef) history.push({ type: "prompt_ref_marker", promptRef, timestamp: entry.timestamp });
		return;
	}
	if (entry.customType === PROMPT_ATTACHMENT_CONTEXT_TYPE || entry.customType === PROMPT_ATTACHMENT_REFERENCE_TYPE) {
		const attachments = parsePromptAttachments(entry.details);
		if (attachments) history.push({ type: "prompt_attachments_marker", attachments, timestamp: entry.timestamp });
		return;
	}
	history.push({
		type: "custom_marker",
		customType: entry.customType,
		...(entry.details === undefined ? {} : { details: entry.details }),
		timestamp: entry.timestamp,
	});
}

function parsePromptResourceRef(entry: ConversationDocumentCustomMessageEntry): PromptResourceRef | undefined {
	if (isRecord(entry.details) && isRecord(entry.details.promptRef)) {
		const { kind, name } = entry.details.promptRef;
		if (typeof kind === "string" && kind.trim() && typeof name === "string" && name.trim()) {
			return { kind: kind.trim(), name: name.trim() };
		}
	}
	return undefined;
}

function parsePromptAttachments(value: unknown): PromptAttachmentRef[] | undefined {
	if (!isRecord(value) || !Array.isArray(value.attachments)) return undefined;
	const attachments: PromptAttachmentRef[] = [];
	for (const candidate of value.attachments) {
		if (!isRecord(candidate)) continue;
		const { kind, path } = candidate;
		if ((kind === "file" || kind === "directory" || kind === "image") && typeof path === "string" && path.trim()) {
			attachments.push({ kind, path: path.trim() });
		}
	}
	return attachments;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
