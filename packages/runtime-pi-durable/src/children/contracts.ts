import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	type ConversationId,
	type Cursor,
	ROOT_CONVERSATION_ID,
	type TaskId,
	type TaskRecord,
	type Tx,
} from "@earendil-works/pi-durable";
import { arr, compile, int, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";

export const taskName = "tengen.child";
export const master = "subagent_master";
const text = str({ pattern: "\\S" });
const line = str({ maxLength: 120, pattern: "^[^\\r\\n\\t]*\\S[^\\r\\n\\t]*$" });
const positive = int({ minimum: 1 });
const fields = {
	type: text,
	name: opt(line),
	summary: line,
	prompt: text,
	scope: opt(text),
	model: opt(text),
	thinking_level: opt(text),
	todos: opt(arr(text, { minItems: 1 })),
};
export const childParameters = obj({
	description: opt(text),
	action: oneOf(["dispatch", "append", "result", "list", "list_types", "capacity", "stop"]),
	tasks: opt(arr(obj(fields), { minItems: 1, maxItems: 8 })),
	id: opt(text),
	ids: opt(arr(text, { minItems: 1 })),
	prompt: opt(text),
	summary: opt(line),
	mode: opt(oneOf(["queue", "immediate"])),
	round: opt(union([oneOf(["last", "all"]), positive])),
	offset: opt(int({ minimum: 0 })),
	limit: opt(positive),
});
export type Request = Static<typeof childParameters>;
export type ChildGrant = {
	type: string;
	scope?: string;
	tools: readonly string[];
	model?: string;
	thinking_level?: string;
	todos?: readonly string[];
};
export type ChildNotice = {
	id: string;
	generation: number;
	status: string;
	result_count: number;
	finalText?: string;
	batchId?: string;
};
export interface DurableChildPolicy {
	/** 覆盖职责、模型选择与子工具实现的不可变产品版本；不能由模型传入。 */
	readonly revision: string;
	readonly maxConcurrent: number;
	readonly maxQueued: number;
	readonly parentTools: readonly string[];
	readonly roles: readonly {
		type: string;
		instructions: string;
		tools: readonly string[];
		writable?: boolean;
		todo?: boolean;
		models?: readonly { model: string; levels: readonly string[]; default_level: string }[];
		default_model?: string;
	}[];
	/** 在事务中同步复核父权限和规范化作用域，不能做 I/O。 */
	authorize(grant: ChildGrant): boolean;
	/** 必须按独立子身份绑定受管工具。禁用时不会转用父工具。 */
	readonly tools?: readonly Pick<RuntimeToolDefinition, "name" | "description" | "inputSchema">[];
	bindTool?(grant: ChildGrant & { id: string }, name: string): RuntimeToolDefinition | undefined;
	/** 已认领的通知只发布一次，正文仍可独立读取。 */
	onNotify?(notices: readonly ChildNotice[]): void;
	onNotifyError?(notices: readonly ChildNotice[], code: "child_notification_failed"): void;
	readonly revoked?: AbortSignal;
}

// 初轮先建立会话级后台 Task，随后由它持有子会话；追加通过 origin 引用同一条不可变边。
const linkSchema = obj({
	...fields,
	parent: positive,
	origin: opt(positive),
	// 仅追加到未终态轮时依赖它成功。失败之后新发的追加不继承该依赖。
	after: opt(positive),
	index: int({ minimum: 0 }),
	revision: text,
	tools: arr(text),
	mode: opt(oneOf(["queue", "immediate"])),
	batch: opt(positive),
	modelPolicy: opt(text),
	choice: opt(text),
});
const round = compile(linkSchema);
export type Link = Static<typeof linkSchema> & { parent: TaskId; origin?: TaskId };
type StoredRound = TaskRecord<
	Link,
	| { phase: "admit" }
	| { phase: "bind"; child: ConversationId }
	| { phase: "receipt"; submission: number; child: ConversationId },
	JsonValue
>;
export type Round = StoredRound & { child: ConversationId };
export function isRound(record: TaskRecord<JsonValue, JsonValue, JsonValue>): record is StoredRound {
	const phase = record.state.checkpoint;
	if (
		record.state.status !== "terminal" &&
		(!phase ||
			typeof phase !== "object" ||
			Array.isArray(phase) ||
			(phase.phase !== "admit" &&
				!(phase.phase === "bind" && typeof phase.child === "number") &&
				!(phase.phase === "receipt" && typeof phase.submission === "number" && typeof phase.child === "number")))
	)
		return false;
	return (
		record.kind === taskName &&
		record.version === 2 &&
		record.conversationId === ROOT_CONVERSATION_ID &&
		record.owner === undefined &&
		record.background &&
		!record.abandonOnRestart &&
		round.check(record.input)
	);
}
export function key(child: ConversationId) {
	return `pi:child:${child}`;
}
export function grantOf({ type, scope, tools, model, thinking_level, todos }: ChildGrant): ChildGrant {
	return { type, scope, tools: [...tools], model, thinking_level, todos: todos && [...todos] };
}
export function proof(input: Link, child: ConversationId, task: TaskId) {
	return createHash("sha256")
		.update(JSON.stringify([child, task, Object.entries(input).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]))
		.digest("hex");
}
export function check(policy: DurableChildPolicy, grant: ChildGrant & { revision: string; choice?: string }) {
	const role = policy.roles.find((r) => r.type === grant.type);
	if (
		!role ||
		policy.revoked?.aborted ||
		grant.revision !== policy.revision ||
		(grant.todos && !role.todo) ||
		(grant.choice &&
			role.models &&
			!role.models.some(
				(choice) => choice.model === grant.choice && choice.levels.includes(grant.thinking_level ?? "off"),
			)) ||
		(grant.choice && !role.models && grant.choice !== "parent") ||
		(grant.scope &&
			(grant.scope.startsWith("/") ||
				grant.scope.includes("\\") ||
				grant.scope.includes(":") ||
				grant.scope.includes("\0") ||
				grant.scope.split("/").some((part) => !part || part === "." || part === ".."))) ||
		grant.tools.some(
			(name) =>
				name === master ||
				!policy.parentTools.includes(name) ||
				!role.tools.includes(name) ||
				!policy.bindTool ||
				!policy.tools?.some((tool) => tool.name === name),
		)
	)
		return false;
	try {
		return policy.authorize(grantOf(grant)) === true;
	} catch {
		// 策略失效与显式撤权同样关闭执行；不把策略异常原文送进工具结果。
		return false;
	}
}

export async function rounds(tx: Tx) {
	const records: Round[] = [];
	let cursor: Cursor | undefined;
	const owned = new Map<TaskId, ConversationId>();
	do {
		const page = await tx.scanConversations({}, 128, cursor);
		for (const row of page.items)
			if (row.owner?.conversationId === ROOT_CONVERSATION_ID && !row.parent) {
				if (owned.has(row.owner.taskId)) throw new Error("Conflicting child ownership");
				owned.set(row.owner.taskId, row.id);
			}
		cursor = page.next;
	} while (cursor);
	do {
		const page = await tx.scanTasks({ kind: taskName, order: "ascending" }, 128, cursor);
		for (const record of page.items) {
			if (!isRound(record)) throw new Error("Invalid child task");
			const child = owned.get(record.input.origin ?? record.id);
			if (!child) throw new Error("Missing child ownership");
			records.push({ ...record, child });
		}
		cursor = page.next;
	} while (cursor);
	return records;
}
