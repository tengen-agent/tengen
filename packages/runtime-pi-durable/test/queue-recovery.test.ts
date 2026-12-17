import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createAssistantMessageEventStream } from "@tengen/ai";
import type { RuntimeRecalledQueuedMessage, SessionEvent } from "@tengen/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { acquireFamily } from "../src/storage/lease.js";
import { openQueue, reply, type Scenario, sessionId } from "./queue-fixture.js";

async function fixture(scenario: Scenario = {}) {
	const directory = await mkdtemp(join(import.meta.dirname, ".queue-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const open = async (path?: string) => {
		const run = await openQueue(directory, scenario, path);
		onTestFinished(() => run.host.close());
		return run;
	};
	return { ...(await open()), directory, open };
}

it("同栈重排把 B 放到压缩之后，立即发送 B 必须拒绝，不能绑定 B 却消费 A", async () => {
	const { host, session, control, bindings, calls } = await fixture();
	await control.change(0, { kind: "pause" });
	for (const text of ["A", "B"]) await session.prompt({ text, streamingBehavior: "followUp" });
	await host.queueSessionContextCompactionAsync(sessionId);
	const [a, b, compact] = control.read().ids;
	const reorder = host.reorderQueuedMessagesAsync(sessionId, [a, compact, b]);
	const promote = host.sendQueuedMessageNow(sessionId, b);
	await Promise.all([reorder, expect(promote).rejects.toThrow()]);
	expect(control.read().ids).toEqual([a, compact, b]);
	expect(host.getQueueState(sessionId).paused).toBe(true);
	expect(bindings).toEqual([]);
	expect(calls).toEqual([]);
});

it("排队压缩策略拒绝，发布一次失败回执并继续后置消息", async () => {
	const held = createAssistantMessageEventStream();
	let summaries = 0;
	const { host, session, calls } = await fixture({
		response: (index) => (index === 2 ? held : reply()),
		summarize() {
			summaries++;
			throw new Error("private summary failure");
		},
	});
	const events: SessionEvent[] = [];
	session.subscribe((event) => events.push(event));
	await session.prompt("seed");
	const first = session.prompt("working");
	await expect.poll(() => calls.length).toBe(2);
	await host.queueSessionContextCompactionAsync(sessionId);
	await session.prompt({ text: "later", streamingBehavior: "followUp" });
	for await (const event of reply()) held.push(event);
	expect((await first).status).toBe("completed");
	await expect
		.poll(() => events.some((event) => event.type === "error" || event.type === "compaction.end"))
		.toBe(true);
	expect(summaries).toBe(1);
	expect(events.filter((event) => event.type === "compaction.end")).toMatchObject([
		{ success: false, reason: "manual", errorMessage: expect.stringMatching(/\S/) },
	]);
	expect(JSON.stringify(events)).not.toContain("private summary failure");
	await expect.poll(() => calls[2]).toContain("later");
	expect(session.readDocument().entries.some((entry) => entry.type === "compaction")).toBe(false);
});

it("前轮终态同步取回 A，之后 B 获取模型绑定失败也必须交还已撤回草稿", async () => {
	const held = createAssistantMessageEventStream();
	const { host, session, calls, control, bindings } = await fixture({
		response: () => held,
		acquire(text) {
			if (text === "B") throw new Error("Binding unavailable");
		},
	});
	const first = session.prompt("working");
	await expect.poll(() => calls.length).toBe(1);
	for (const text of ["A", "B"]) await session.prompt({ text, messageId: text, streamingBehavior: "followUp" });
	const [a, b] = control.read().ids;
	let recall: Promise<RuntimeRecalledQueuedMessage | null> | undefined;
	session.subscribe((event) => {
		if (event.type === "conversation.turn.completed") recall ??= host.recallQueuedMessageAsync(sessionId, a);
	});
	for await (const event of reply()) held.push(event);
	await first;
	if (!recall) throw new Error("No completed turn");
	await expect(recall).resolves.toMatchObject({ id: a, text: "A", messageId: "A" });
	await expect.poll(() => bindings).toContain("B");
	expect(control.read().ids).toEqual([b]);
	expect(calls).toHaveLength(1);
});

it("受管操作执行中清空后续消息，成功提交后新消息不应被永久暂停", async () => {
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let started = false;
	const { host, session, calls } = await fixture({
		response: (index) => reply(index === 1),
		operations: {
			subject: "isolated",
			tools: [{ name: "render", description: "Render", parameters: { type: "object" }, target: "fixture:v1" }],
			async start({ operationId }) {
				started = true;
				await gate;
				return { operationId, status: "succeeded" };
			},
			async cancel() {
				throw new Error("Unexpected cancellation");
			},
			async get() {
				throw new Error("Unexpected lookup");
			},
		},
	});
	const first = session.prompt("render");
	try {
		await expect.poll(() => started).toBe(true);
		await session.prompt({ text: "discard", streamingBehavior: "followUp" });
		expect(await host.clearQueueAsync(sessionId)).toEqual({ steering: [], followUp: ["discard"] });
	} finally {
		finish();
	}
	expect((await first).status).toBe("completed");
	expect((await session.prompt("fresh")).status).toBe("completed");
	expect(calls).toHaveLength(3);
	expect(calls[2]).toContain("fresh");
	expect(host.getQueueState(sessionId)).toMatchObject({ paused: false, entries: [] });
});

async function submissions(directory: string, path: string) {
	const lease = await acquireFamily(directory, sessionId, path);
	try {
		return await lease.offline(async (copy) => {
			const storage = await openNodeSqliteStorage(copy);
			try {
				const page = await storage.scanSubmissions({ order: "ascending" }, 10, undefined, ctx);
				return page.items.map(({ id, requestId, status, reason }) => ({ id, requestId, status, reason }));
			} finally {
				await storage.close(ctx);
			}
		});
	} finally {
		await lease.release();
	}
}

it("首条撤回真实提交后强退，重开只完成原集合、保留已提交历史和后续新消息", async () => {
	const { host, session, directory, open } = await fixture();
	await session.prompt({ text: "seed", messageId: "seed" });
	const path = session.sessionPath;
	if (!path) throw new Error("Missing queue database");
	await host.close();
	// SQLite 在 COMMIT 后才调用 receive。停在第一条撤回已提交、其余两条仍在 Inbox 的窗口。
	const script = `
		import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
		import { openQueue, sessionId } from "./queue-fixture.ts";
		const { host, session, control } = await openQueue(process.argv[1], {}, process.argv[2]);
		await control.change(control.read().revision, {kind:"pause"});
		for (const text of ["A", "B", "C"]) await session.prompt({ text, messageId:text, streamingBehavior:"followUp" });
		const commit = SqliteStorage.prototype.commit;
		SqliteStorage.prototype.commit = function(batches, receive, context) {
			const withdraw = batches.some(batch => batch.some(w => w.type === "submission" && w.value.status === "unanswered" && w.value.reason === "aborted"));
			return commit.call(this, batches, withdraw ? () => process.exit(77) : receive, context);
		};
		await host.clearQueueAsync(sessionId);
		throw new Error("Missing clear interruption");
	`;
	const child = spawnSync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script, directory, path],
		{
			cwd: import.meta.dirname,
			env: { SystemRoot: process.env.SystemRoot },
			encoding: "utf8",
			timeout: 15000,
			killSignal: "SIGKILL",
		},
	);
	if (child.error) throw child.error;
	expect(child.status, child.stderr).toBe(77);
	const before = await submissions(directory, path);
	expect(before).toMatchObject([
		{ requestId: "user:seed", status: "done" },
		{ requestId: "user:A", status: "unanswered", reason: "aborted" },
		{ requestId: "user:B", status: "queued" },
		{ requestId: "user:C", status: "queued" },
	]);
	const reopened = await open(path);
	expect(reopened.host.getQueueState(sessionId)).toMatchObject({ paused: false, entries: [] });
	expect(reopened.calls).toEqual([]);
	expect((await reopened.session.prompt({ text: "fresh", messageId: "fresh" })).status).toBe("completed");
	expect(reopened.calls).toHaveLength(1);
	await reopened.host.close();
	const after = await submissions(directory, path);
	expect(after).toMatchObject([
		before[0],
		...before.slice(1).map((row) => ({ ...row, status: "unanswered", reason: "aborted" })),
		{ requestId: "user:fresh", status: "done" },
	]);
}, 25000);
