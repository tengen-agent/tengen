import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { type ConversationDocument, selectConversationDocumentEntries } from "@tengen/runtime-core/conversation";
import type { TodoItem, TodoSnapshot } from "./contracts.js";
import { CodingAgentTodoItemSchema } from "./todo-session-extension-contract.js";

export const TODO_SNAPSHOT_TYPE = "todo_snapshot";

const TodoSnapshotSchema = Type.Union([
	Type.Array(CodingAgentTodoItemSchema),
	Type.Object(
		{
			items: Type.Array(CodingAgentTodoItemSchema),
			lockedBy: Type.Union([Type.Literal("scene"), Type.Null()]),
		},
		{ additionalProperties: false },
	),
]);

export function parseTodoSnapshot(value: unknown, entryId: string): TodoSnapshot {
	if (!Value.Check(TodoSnapshotSchema, value)) {
		throw new Error(`Invalid ${TODO_SNAPSHOT_TYPE} entry: ${entryId}`);
	}
	return value as TodoSnapshot;
}

export function latestTodoSnapshot(document: ConversationDocument): TodoSnapshot | undefined {
	const entries = selectConversationDocumentEntries(document);
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "custom" || entry.customType !== TODO_SNAPSHOT_TYPE) continue;
		return parseTodoSnapshot(entry.data, entry.id);
	}
	return undefined;
}

/** 与运行时恢复共用活动分支规则；复制条目，避免查看器改写缓存中的源文档。 */
export function readConversationTodoItems(document: ConversationDocument): readonly TodoItem[] {
	const snapshot = latestTodoSnapshot(document);
	if (!snapshot) return [];
	return (Array.isArray(snapshot) ? snapshot : snapshot.items).map((item) => ({ ...item }));
}
