import * as projection from "@tengen/runtime-core/conversation";
import type { StoredSessionEvent } from "@tengen/runtime-core/kernel";
import type { ConversationDocumentOperationRecord } from "@tengen/runtime-storage/conversation";
import { describe, expect, it, vi } from "vitest";
import {
	type ConversationBodyRecord,
	documentFromFile,
	extendDocumentWithRecords,
	parseConversationFile,
} from "../../src/conversation/conversation-file-codec.js";

const sessionId = "replay";
const timestamp = "2026-12-16T00:00:00.000Z";
const header = { recordType: "conversation.header", schemaVersion: 2, sessionId, createdAt: 1 };

function operation(revision: number, command: ConversationDocumentOperationRecord["command"]): ConversationBodyRecord {
	return { recordType: "conversation.document.operation", schemaVersion: 2, revision, command };
}

function custom(revision: number, entryId = `custom-${revision}`): ConversationBodyRecord {
	return operation(revision, {
		type: "custom.append",
		entryId,
		customType: "progress",
		data: { revision },
		timestamp,
	});
}

function message(sequence: number, parentId: string | null, id = `m-${sequence}`): ConversationBodyRecord {
	return {
		recordType: "conversation.event",
		schemaVersion: 2,
		sequence,
		documentEntry: { id, parentId, timestamp },
		event: userMessage(sequence),
	};
}

function userMessage(sequence: number): StoredSessionEvent {
	return {
		type: "message.appended",
		sessionId,
		turnId: `turn-${sequence}`,
		message: { role: "user", content: `question ${sequence}`, timestamp: sequence },
		timestamp: sequence,
	};
}

function parsed(records: ConversationBodyRecord[]) {
	return parseConversationFile(
		[header, ...records].map((record) => `${JSON.stringify(record)}\n`).join(""),
		sessionId,
	);
}

describe("conversation file replay", () => {
	it("长会话冷开时普通消息与状态追加只处理线性规模的文档节点", () => {
		const records: ConversationBodyRecord[] = [];
		for (let i = 1; i <= 256; i++) records.push(custom(2 * i - 1), message(i, `custom-${2 * i - 1}`));
		const file = parsed(records);
		// 计量交给不可变投影函数扫描和复制的节点数，不以机器耗时作为断言。
		const commands = vi.spyOn(projection, "applyConversationDocumentCommand");
		const events = vi.spyOn(projection, "applyStoredEventToConversationDocument");
		try {
			const document = documentFromFile(sessionId, file);
			expect(document.entries).toHaveLength(records.length);
			expect(document.entries.at(-1)).toMatchObject({ id: "m-256", parentId: "custom-511" });
			const work = [...commands.mock.calls, ...events.mock.calls].reduce(
				(sum, [doc]) => sum + doc.entries.length,
				0,
			);
			expect(work).toBeLessThanOrEqual(2 * records.length);
		} finally {
			commands.mockRestore();
			events.mockRestore();
		}
	});

	it("切换分支、删除消息与续写后，冷开和增量投影均与逐条执行合同一致", () => {
		const file = parsed([
			message(1, null),
			custom(2),
			message(2, "m-1"),
			operation(4, { type: "active_leaf.set", entryId: "custom-2" }),
			custom(5),
			operation(6, { type: "message.delete", entryId: "m-1" }),
			operation(7, { type: "session.name.set", name: " example " }),
			message(3, "m-2"),
			custom(9),
		]);
		const initial = documentFromFile(sessionId, parsed([]));
		const expected = file.records.reduce((doc, record) => {
			if (record.recordType === "conversation.document.operation") {
				return projection.applyConversationDocumentCommand(doc, record.command, record.revision).document;
			}
			const ref = record.schemaVersion === 2 ? record.documentEntry : undefined;
			return projection.applyStoredEventToConversationDocument(doc, record.event, record.sequence, ref ?? undefined);
		}, initial);
		expect(documentFromFile(sessionId, file)).toStrictEqual(expected);
		const prefix = extendDocumentWithRecords(sessionId, initial, file.records.slice(0, 2));
		Object.freeze(prefix.entries);
		expect(extendDocumentWithRecords(sessionId, prefix, file.records.slice(2))).toStrictEqual(expected);
		expect(prefix.entries).toHaveLength(2);
	});

	it("删除后不可再引用被删除的父节点", () => {
		const initial = documentFromFile(sessionId, parsed([]));
		const records = [message(1, null), operation(2, { type: "message.delete", entryId: "m-1" }), message(2, "m-1")];
		expect(() => extendDocumentWithRecords(sessionId, initial, records)).toThrow(
			expect.objectContaining({ cause: new Error("Conversation document parent does not exist: m-1") }),
		);
	});

	it("已持久化的相同署名消息仍判定为非法 no-op", () => {
		const command = {
			type: "message.append",
			record: {
				id: "attributed",
				turnId: "turn-1",
				kind: "user",
				author: { kind: "user", id: "author" },
				message: { role: "user", content: "question", timestamp: 1 },
				timestamp: 1,
			},
		} as const;
		const file = parsed([operation(1, command), custom(2), operation(3, command)]);
		expect(() => documentFromFile(sessionId, file)).toThrow(
			expect.objectContaining({ cause: new Error("Document operation 3 is a persisted no-op") }),
		);
	});

	it("旧版事件和隐式失败节点沿用父链，失败不增加文档修订号", () => {
		const legacy = (sequence: number, event: StoredSessionEvent): ConversationBodyRecord => ({
			recordType: "conversation.event",
			schemaVersion: 1,
			sequence,
			event,
		});
		const initial = projection.createEmptyConversationDocument({ sessionId, createdAt: 1 });
		const document = extendDocumentWithRecords(sessionId, initial, [
			legacy(1, userMessage(1)),
			legacy(2, {
				type: "turn.failed",
				sessionId,
				turnId: "turn-1",
				timestamp: 2,
				error: { code: "AI_TRANSPORT_FAILED", message: "failed", retryable: false, origin: "provider" },
			}),
			legacy(3, userMessage(3)),
		]);
		expect(document).toMatchObject({
			revision: 2,
			journalVersion: 3,
			activeLeafId: "event-3",
			entries: [{ id: "event-1" }, { id: "event-2", parentId: "event-1" }, { id: "event-3", parentId: "event-2" }],
		});
	});

	it.each([
		[custom(4, "m-1"), "entry already exists: m-1"],
		[message(2, "custom-3", "custom-2"), "entry already exists: custom-2"],
		[message(2, "missing"), "parent does not exist: missing"],
		[message(3, "m-1"), "journal sequence 3 does not follow 1"],
		[custom(5), "revision 5 does not follow 3"],
	] as const)("异常追加保留原始错误且不污染旧文档：%s", (invalid, reason) => {
		const initial = documentFromFile(sessionId, parsed([message(1, null)]));
		expect(() => extendDocumentWithRecords(sessionId, initial, [custom(2), custom(3), invalid])).toThrow(
			expect.objectContaining({
				code: "conversation_corrupt",
				cause: expect.objectContaining({ message: expect.stringContaining(reason) }),
			}),
		);
		expect(initial.entries).toHaveLength(1);
	});
});
