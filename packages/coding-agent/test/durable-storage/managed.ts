import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	LiveDoc,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

// 独立 Node 入口。每个临时目录模拟一个受管会话族，外部操作记录与 Pi 库相互独立。
const family = relative(import.meta.dirname, process.cwd());
assert.match(family, /^\.trial-\w+$/);
const [, , action, noticeId] = process.argv;
assert.ok(action === "managed-crash" || action === "claim" || action === "duplicate");
const notice = defineSignal({ name: "probe.finished", version: 1, schema: str() });
const model = fauxProvider();
const models = createModels();
models.setProvider(model.provider);
model.setResponses([
	fauxAssistantMessage(fauxToolCall("issue", { label: "sample" }, { id: "issue-1" }), { stopReason: "toolUse" }),
]);

let queries = 0;
const issue = defineTool({
	name: "issue",
	description: "Get a managed ticket",
	parameters: obj({ label: str() }),
	// 只允许此代理重入。首次发出前持久化意图；已有意图或恢复进程均无再次发出的路径。
	replay: "safe",
	execute: async ({ label }, api, ctx) => {
		const binding = {
			family,
			principal: "fixture-owner",
			conversation: api.conversationId,
			task: api.taskId,
			call: api.callId,
			target: "tickets",
			digest: createHash("sha256").update(JSON.stringify({ label })).digest("hex"),
		};
		const intent = await api.memo<{ id: string; binding: typeof binding }>("operation", ctx);
		if (!intent && action === "managed-crash") {
			const operation = await api.memo("operation", { id: randomUUID(), binding }, ctx);
			const ticket = randomUUID();
			appendFileSync("effects", `${operation.id}:${api.taskId}:${ticket}\n`, { flush: true });
			writeFileSync(`receipt-${operation.id}`, JSON.stringify({ operation, status: "completed", ticket }), {
				flag: "wx",
				flush: true,
			});
			process.exit(77);
		}
		if (!intent || !/^[a-f0-9-]{36}$/.test(intent.id) || !isDeepStrictEqual(intent.binding, binding)) {
			throw new Error("unbound_operation");
		}
		const signal = await api.readSignal(notice, intent.id, ctx);
		if (signal && (signal.kind !== "value" || signal.value !== intent.id)) throw new Error("unexpected_notice");
		queries++;
		const path = `receipt-${intent.id}`;
		if (!existsSync(path)) throw new Error("unknown_operation");
		const record: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!record ||
			typeof record !== "object" ||
			!("operation" in record) ||
			!isDeepStrictEqual(record.operation, intent)
		) {
			throw new Error("operation_mismatch");
		}
		if (
			!("status" in record) ||
			record.status !== "completed" ||
			!("ticket" in record) ||
			typeof record.ticket !== "string" ||
			!record.ticket
		) {
			throw new Error("unknown_operation");
		}
		return { output: [{ type: "text", text: record.ticket }], control: { terminate: true } };
	},
});

const registry = createRegistry();
registry.install(defineExtension({ name: "tickets", tools: [issue] }));
const harness = await Harness.open(await openNodeSqliteStorage("session.db"), { models, registry }, context);
try {
	// 限制为一轮工具，未知或拒绝时也不能让模型发起下一轮。
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" }, maxTurns: 1 } });
	if (action === "managed-crash") {
		await (await root.submit({ type: "input", content: "issue" }, context)).wait(context);
		assert.fail("Expected exit after external completion");
	}
	assert.equal((await harness.inspect(context)).scheduling, "paused");
	const before = (await root.entries({}, 20, undefined, context)).items.filter(ToolResultEntry.is);
	const task = (await harness.snapshot(LiveDoc, root.id, context))?.tools?.[0]?.taskId ?? before[0]?.byTaskId;
	assert.ok(task);
	assert.equal(queries, 0);
	if (action === "duplicate") {
		assert.equal(before.length, 1);
		assert.equal(await harness.signal(task, notice, noticeId, noticeId, context), "closed");
	} else {
		assert.equal(before.length, 0);
		assert.equal((await harness.getTask(task, context))?.state.status, "pending");
		if (noticeId) {
			// 通知不是成功证据，重复到达也不能替代对宿主终态的查询。
			const notify = () => harness.commit((tx) => tx.signal(task, notice, noticeId, noticeId), context);
			assert.equal(await notify(), "delivered");
			assert.equal(await notify(), "duplicate");
		}
		harness.resume();
	}
	await harness.waitForIdle(context);
	const terminal = (await harness.getTask(task, context))?.state;
	assert.equal(terminal?.status, "terminal");
	const entries = (await root.entries({}, 20, undefined, context)).items.filter(ToolResultEntry.is);
	assert.equal(entries.length, 1);
	const [entry] = entries;
	assert.equal(entry.byTaskId, task);
	if (action === "duplicate") assert.deepEqual(entries, before);
	const result = terminal.outcome.result;
	assert.ok(
		result && typeof result === "object" && "kind" in result && result.kind === "model" && "entryId" in result,
	);
	assert.equal(result.entryId, entry.id);
	const message = entry.model?.[0];
	assert.ok(message?.role === "toolResult");
	assert.equal(message.toolCallId, "issue-1");
	assert.equal(model.state.callCount, 0);
	console.log(
		JSON.stringify({
			task,
			queries,
			outcome: terminal.outcome.status,
			error: message.isError,
			output: message.content,
			diagnostics: entry.data.diagnostics,
		}),
	);
} finally {
	await harness.close(context);
}
