import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { HistoryEntry, HistoryMessageBranch } from "@tengen/runtime-core";
import {
	type ConversationDocument,
	type ConversationDocumentEntry,
	createEmptyConversationDocument,
	projectConversationDocumentHistory,
	selectConversationDocumentBranch,
} from "@tengen/runtime-core/conversation";
import {
	ConversationDocumentEntrySchema,
	ConversationMessageSchema,
	type ReadConversationFileHeader,
} from "@tengen/runtime-storage/conversation";
import {
	type ConversationBodyRecord,
	extendDocumentWithRecords,
	parseAppendedConversationRecords,
} from "./conversation-file-codec.js";

const DEFERRED_TEXT_TOOLS = new Set(["read", "grep", "glob", "dir_tree"]);
const INLINE_TOOL_TEXT_BYTES = 64 * 1024;
const optionalId = Type.Optional(Type.String());
const natural = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const historyKinds = [
	"message",
	"compaction",
	"assistant_turn_timing",
	"turn_file_changes",
	"turn_file_change_state",
	"error",
	"custom_marker",
	"prompt_ref_marker",
	"prompt_attachments_marker",
	"tool_timing",
] as const satisfies readonly HistoryEntry["type"][];
const assistantSchema = Type.Extract(ConversationMessageSchema, Type.Object({ role: Type.Literal("assistant") }));
const summarySchema = Type.Object(
	{
		type: Type.Union(historyKinds.map((kind) => Type.Literal(kind))),
		role: optionalId,
		turnId: optionalId,
		entryId: optionalId,
		messageId: optionalId,
		userText: Type.Optional(Type.String({ maxLength: 128 })),
		timestamp: Type.Optional(Type.Number()),
		model: Type.Optional(
			Type.Object({ provider: Type.String(), id: Type.String() }, { additionalProperties: false }),
		),
		usage: Type.Optional(Type.Index(assistantSchema, ["usage"])),
		toolCallId: optionalId,
		toolCallIds: Type.Optional(Type.Array(Type.String())),
		toolNames: Type.Optional(Type.Array(Type.String())),
		deferredText: Type.Optional(Type.Boolean()),
		hasModel: Type.Optional(Type.Boolean()),
		hasTimestamp: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

/** 供宿主分组的记录摘要。原始内容只能通过对应快照的 read 获取。 */
export type IndexedHistoryRecord = Readonly<Static<typeof summarySchema>>;

export const nodeSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		parentId: Type.Union([Type.Null(), Type.String()]),
		timestamp: Type.String(),
		kind: Type.Union([
			Type.Literal("message"),
			Type.Literal("compaction"),
			Type.Literal("label"),
			Type.Literal("other"),
		]),
		role: optionalId,
		continuation: Type.Optional(Type.Boolean()),
		toolName: optionalId,
		toolCallId: optionalId,
		offset: natural,
		size: natural,
		digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		// 省略序号表示 Seed 内的独立条目；文档操作和事件都记录读取前的日志位置。
		journalBefore: Type.Optional(natural),
		revisionBefore: Type.Optional(natural),
		result: Type.Array(summarySchema, { maxItems: 2 }),
	},
	{ additionalProperties: false },
);
export type IndexNode = Static<typeof nodeSchema>;
export type Locator = Pick<IndexNode, "offset" | "size" | "digest" | "journalBefore" | "revisionBefore">;

function summarize(row: HistoryEntry): IndexedHistoryRecord {
	if (row.type === "message") {
		const message = row.message;
		const identity = {
			type: row.type,
			role: message.role,
			entryId: row.entryId,
			turnId: row.turnId,
			messageId: row.messageId,
			timestamp: message.timestamp,
		};
		if (message.role === "user") {
			let userText = "";
			if (typeof message.content === "string") userText = message.content.slice(0, 128);
			else
				for (const part of message.content) {
					if (part.type === "text") userText += part.text.slice(0, 128 - userText.length);
					if (userText.length === 128) break;
				}
			return { ...identity, hasTimestamp: message.timestamp !== undefined, userText };
		}
		if (message.role === "assistant") {
			const calls = message.content.filter((part) => part.type === "toolCall");
			return {
				...identity,
				hasModel: Boolean(message.provider && message.model),
				model: { provider: message.provider, id: message.model },
				usage: message.usage,
				toolCallIds: calls.map((call) => call.id),
				toolNames: [...new Set(calls.map((call) => call.name))],
			};
		}
		const [part] = message.content;
		const canDefer =
			message.isError === false &&
			message.details === undefined &&
			DEFERRED_TEXT_TOOLS.has(message.toolName) &&
			message.content.length === 1 &&
			part.type === "text" &&
			Buffer.byteLength(part.text, "utf8") > INLINE_TOOL_TEXT_BYTES;
		return { ...identity, toolCallId: message.toolCallId, ...(canDefer ? { deferredText: true } : {}) };
	}
	if (row.type === "turn_file_changes") return { type: row.type, turnId: row.changes.turnId };
	if (row.type === "turn_file_change_state") return { type: row.type, turnId: row.state.turnId };
	if (row.type === "tool_timing") return { type: row.type, toolCallId: row.toolCallId };
	return {
		type: row.type,
		...("turnId" in row ? { turnId: row.turnId } : {}),
		...("entryId" in row ? { entryId: row.entryId } : {}),
	};
}

/** 只保留分支选择要用的结构字段。不得将占位条目交给 Runtime 或作为正文返回。 */
function structuralEntry(node: IndexNode): ConversationDocumentEntry {
	const base = { id: node.id, parentId: node.parentId, timestamp: node.timestamp };
	switch (node.kind) {
		case "message":
			return {
				...base,
				type: "message",
				message: { role: node.role, toolCallId: node.toolCallId, toolName: node.toolName },
				...(node.continuation ? { origin: { kind: "continuation", source: "" } } : {}),
			};
		case "label":
			return { ...base, type: "label", targetId: "" };
		case "compaction":
			return { ...base, type: "compaction", summary: "", firstKeptEntryId: node.id, tokensBefore: 0 };
		case "other":
			return { ...base, type: "custom", customType: "" };
	}
}

// 历史投影除兄弟版本外仅工具计时依赖父节点的工具身份。父节点不再向上遍历，也不读取其正文。
function projectEntry(
	doc: ConversationDocument,
	entry: ConversationDocumentEntry,
	parent?: ConversationDocumentEntry,
): HistoryEntry[] {
	const withParent = entry.type === "custom_message" && parent?.type === "message";
	const entries = withParent ? [{ ...parent, parentId: null }, entry] : [entry];
	const result = projectConversationDocumentHistory({ ...doc, entries, activeLeafId: entry.id });
	if (withParent && result[0]?.type === "message") result.shift();
	return result;
}

export interface IndexedPosition {
	readonly node: IndexNode;
	readonly index: number;
	readonly branch?: HistoryMessageBranch;
}

/** 只在宿主显式请求的折叠展示页使用。保留原记录身份，后续完整读取仍按原位置校验。 */
export function deferredToolEntry({ node, index }: IndexedPosition): HistoryEntry {
	const row = node.result[index];
	if (
		node.kind !== "message" ||
		row.type !== "message" ||
		row.role !== "toolResult" ||
		!row.deferredText ||
		!node.toolName ||
		!DEFERRED_TEXT_TOOLS.has(node.toolName) ||
		node.toolCallId === undefined ||
		row.toolCallId !== node.toolCallId ||
		row.timestamp === undefined ||
		node.id !== row.entryId
	) {
		throw new Error("Invalid indexed tool result metadata");
	}
	return {
		type: "message",
		entryId: node.id,
		parentId: node.parentId,
		...(row.turnId === undefined ? {} : { turnId: row.turnId }),
		...(row.messageId === undefined ? {} : { messageId: row.messageId }),
		message: {
			role: "toolResult",
			toolName: node.toolName,
			toolCallId: node.toolCallId,
			timestamp: row.timestamp,
			isError: false,
			content: [{ type: "text", text: "" }],
		},
	};
}

export class IndexProjection {
	private readonly byId = new Map<string, ConversationDocumentEntry>();
	private readonly entries: ConversationDocumentEntry[] = [];
	private doc: ConversationDocument;
	readonly nodes: IndexNode[] = [];

	constructor(readonly header: ReadConversationFileHeader) {
		this.doc = createEmptyConversationDocument({ sessionId: header.sessionId, createdAt: header.createdAt });
	}

	get version() {
		const { journalVersion, revision, activeLeafId } = this.doc;
		return { journalVersion, documentRevision: revision, activeLeafId };
	}

	restore(nodes: IndexNode[], version: IndexProjection["version"]): void {
		for (const node of nodes) this.register(node);
		this.doc = {
			...this.doc,
			journalVersion: version.journalVersion,
			revision: version.documentRevision,
			activeLeafId: version.activeLeafId,
		};
	}

	private register(node: IndexNode): void {
		if (!node.id || this.byId.has(node.id)) throw new Error("Duplicate or empty indexed entry id");
		const stub = structuralEntry(node);
		this.entries.push(stub);
		this.byId.set(node.id, stub);
		this.nodes.push(node);
	}

	private add(entry: ConversationDocumentEntry, locator: Locator, parent?: ConversationDocumentEntry): void {
		const { id, parentId, timestamp } = entry;
		const node: IndexNode = {
			...locator,
			id,
			parentId,
			timestamp,
			kind: entry.type === "message" || entry.type === "compaction" || entry.type === "label" ? entry.type : "other",
			result: projectEntry(this.doc, entry, parent).map(summarize),
		};
		if (entry.type === "message") {
			if (entry.origin?.kind === "continuation") node.continuation = true;
			const message = entry.message;
			if (message && typeof message === "object" && "role" in message && typeof message.role === "string") {
				node.role = message.role;
				if (message.role === "toolResult") {
					if ("toolCallId" in message && typeof message.toolCallId === "string")
						node.toolCallId = message.toolCallId;
					if ("toolName" in message && typeof message.toolName === "string") node.toolName = message.toolName;
				}
			}
		}
		this.register(node);
	}

	seed(document: ConversationDocument, locators: Locator[]): void {
		const byId = new Map(document.entries.map((entry) => [entry.id, entry]));
		for (const [i, entry] of document.entries.entries())
			this.add(entry, locators[i], entry.parentId ? byId.get(entry.parentId) : undefined);
		this.doc = { ...this.doc, revision: document.revision, activeLeafId: document.activeLeafId };
	}

	append(record: ConversationBodyRecord, locator: Locator): boolean {
		// 删除和替换会重写既有节点父链，不能把追加的物理行当作逻辑追加。
		if (
			record.recordType === "conversation.document.operation" &&
			(record.command.type === "message.delete" || record.command.type === "user_turn.replace")
		)
			return false;
		const { journalVersion, revision, activeLeafId } = this.doc;
		const reference =
			record.recordType === "conversation.event" && record.schemaVersion === 2 ? record.documentEntry : undefined;
		const parentId = reference ? reference.parentId : activeLeafId;
		const parent = parentId ? this.byId.get(parentId) : undefined;
		// 需要整棵树的命令及压缩复用完整结构；普通事件只需父节点，重复 ID 由 register 的 Map 校验。
		const all =
			record.recordType !== "conversation.event"
				? record.command.type !== "custom.append" && record.command.type !== "message.append"
				: record.event.type === "context.compacted";
		const entries = all ? this.entries : parent ? [parent] : [];
		const updated = extendDocumentWithRecords(this.header.sessionId, { ...this.doc, entries }, [record]);
		if (updated.entries.length > entries.length)
			this.add(
				updated.entries[entries.length],
				{ ...locator, journalBefore: journalVersion, revisionBefore: revision },
				parent,
			);
		this.doc = {
			...this.doc,
			journalVersion: updated.journalVersion,
			revision: updated.revision,
			activeLeafId: updated.activeLeafId,
		};
		return true;
	}

	positions(): IndexedPosition[] {
		const doc = { ...this.doc, entries: this.entries };
		const versions = new Map<string, HistoryMessageBranch>();
		for (const row of projectConversationDocumentHistory(doc)) {
			if (row.type === "message" && row.branch && row.entryId) versions.set(row.entryId, row.branch);
		}
		const nodes = new Map(this.nodes.map((node) => [node.id, node]));
		const positions: IndexedPosition[] = [];
		for (const entry of selectConversationDocumentBranch(doc)) {
			const node = nodes.get(entry.id);
			if (!node) throw new Error("Missing history index node");
			for (let index = 0; index < node.result.length; index++)
				positions.push({ node, index, branch: versions.get(entry.id) });
		}
		return positions;
	}

	decode(position: IndexedPosition, bytes: Buffer): HistoryEntry {
		const { node, index, branch } = position;
		const parent = node.parentId ? this.byId.get(node.parentId) : undefined;
		let entry: ConversationDocumentEntry;
		if (node.journalBefore === undefined) {
			const seed: unknown = JSON.parse(bytes.toString("utf8"));
			if (!Value.Check(ConversationDocumentEntrySchema, seed)) throw new Error("Invalid indexed seed entry");
			entry = seed as ConversationDocumentEntry;
		} else {
			const parsed = parseAppendedConversationRecords(
				bytes.toString("utf8"),
				this.header.sessionId,
				this.header,
				node.journalBefore + 1,
			);
			if (!parsed || parsed.records.length !== 1 || node.revisionBefore === undefined)
				throw new Error("Invalid indexed record");
			const [record] = parsed.records;
			const entries = parent ? [parent] : [];
			let activeLeafId = node.parentId;
			if (
				record.recordType === "conversation.event" &&
				record.event.type === "context.compacted" &&
				"firstKeptEntryId" in record.event.record
			) {
				// 已在建索引时校验完整祖先关系；仅重放这一条时同时提供已验证的边界和记录父级。
				const kept = this.byId.get(record.event.record.firstKeptEntryId);
				if (!kept) throw new Error("Missing indexed compaction boundary");
				activeLeafId = kept.id;
				if (kept !== parent) entries.push(kept);
			}
			const doc = {
				...this.doc,
				activeLeafId,
				entries,
				journalVersion: node.journalBefore,
				revision: node.revisionBefore,
			};
			entry = extendDocumentWithRecords(this.header.sessionId, doc, parsed.records).entries[entries.length];
		}
		if (!entry || entry.id !== node.id || entry.parentId !== node.parentId)
			throw new Error("Indexed history entry changed");
		const result = projectEntry(this.doc, entry, parent)[index];
		if (!result || result.type !== node.result[index].type) throw new Error("Invalid history projection");
		if (result.type === "message" && branch) result.branch = branch;
		return result;
	}
}
