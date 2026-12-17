import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { CompactionTask, GenerationTask, ToolTask } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { SessionEvent } from "@tengen/runtime-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { readDurableHistory } from "../../src/index.js";
import { acquireFamily } from "../../src/storage/lease.js";
import { open, sessionId } from "./scenario.js";

async function isolated() {
	const directory = await mkdtemp(join(import.meta.dirname, ".recovery-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const file = join(directory, "effects");
	await writeFile(file, "");
	const session = await open(directory);
	onTestFinished(() => session.lifecycle.dispose());
	const path = session.lifecycle.sessionPath;
	if (!path) throw new Error("Missing isolated SQLite path");
	return { directory, session, path, effects: () => readFile(file, "utf8") };
}

it.each(["placed", "done", "lost-ack"])("SQLite 在 %s 阶段失败后阻止新准入，不重发或发布未确认事实", async (phase) => {
	const { session, directory, path, effects } = await isolated();
	const { turnControl, eventStream } = session.corePorts;
	const events: SessionEvent[] = [];
	eventStream.subscribe((event) => events.push(event));
	const commit = SqliteStorage.prototype.commit;
	let failures = 0;
	const spy = vi.spyOn(SqliteStorage.prototype, "commit").mockImplementation(async function (
		this: SqliteStorage,
		batches,
		receive,
		context,
	) {
		const target = phase === "lost-ack" ? "done" : phase;
		if (batches.some((batch) => batch.some((w) => w.type === "submission" && w.value.status === target))) {
			// SqliteStorage 仅在 SQL COMMIT 返回后才调用 receive。丢弃回执，保留落盘事实。
			if (phase === "lost-ack") {
				return commit.call(
					this,
					batches,
					() => {
						failures++;
						throw new Error("injected storage acknowledgement failure");
					},
					context,
				);
			}
			failures++;
			throw new Error("injected storage failure");
		}
		return commit.call(this, batches, receive, context);
	});
	try {
		await expect(turnControl.prompt({ text: "first", messageId: "failed" })).rejects.toThrow(/storage/i);
		await expect(turnControl.prompt({ text: "second" })).rejects.toThrow(/storage/i);
		await expect(turnControl.retry()).rejects.toThrow(/storage/i);
		await expect(turnControl.continue()).rejects.toThrow(/storage/i);
		await expect(session.queueController?.resumeQueue()).rejects.toThrow(/storage/i);
		expect(failures).toBe(1);
	} finally {
		spy.mockRestore();
	}
	const expected = phase === "placed" ? [] : ["user"];
	expect(events.filter((e) => e.type === "conversation.message.appended").map((e) => e.message.role)).toEqual(
		expected,
	);
	expect(events.filter((e) => e.type === "conversation.turn.failed" || e.type === "error")).toMatchObject([
		{ type: phase === "placed" ? "error" : "conversation.turn.failed", error: { retryable: false } },
	]);
	expect(events.some((e) => e.type === "conversation.turn.completed" || e.type === "usage.update")).toBe(false);
	expect({ active: turnControl.readActiveTurnId?.(), busy: session.executionController.isBusy() }).toEqual({
		active: undefined,
		busy: false,
	});
	await session.lifecycle.dispose();
	const history = await readDurableHistory(directory, sessionId, path);
	expect(history.flatMap((e) => (e.type === "message" ? [e.message.role] : []))).toEqual(
		phase === "lost-ack" ? ["user", "assistant"] : expected,
	);
	if (phase === "lost-ack") {
		const reopened = await open(directory, path);
		try {
			const result = await reopened.corePorts.turnControl.prompt({ text: "first", messageId: "failed" });
			expect(result).toMatchObject({
				status: "completed",
				turnId: events.find((e) => e.type === "conversation.turn.started")?.turnId,
			});
			expect(reopened.historyReader.readHistory()).toEqual(history);
		} finally {
			await reopened.lifecycle.dispose();
		}
	}
	expect(await effects()).toBe(phase === "placed" ? "" : "model\n");
});

function crash(directory: string, path: string, stage: string) {
	const script = `import {interrupt} from './scenario.ts'; await interrupt(...process.argv.slice(1))`;
	const run = spawnSync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script, directory, path, stage],
		{
			cwd: import.meta.dirname,
			env: { SystemRoot: process.env.SystemRoot },
			encoding: "utf8",
			timeout: 15_000,
			killSignal: "SIGKILL",
		},
	);
	if (run.error) throw run.error;
	expect(run.status, `${stage}: ${run.stderr}`).toBe(77);
}

// 不用 LiveDoc 猜任务进度：在静止库的隔离备份上核对真实 Task 状态及重启计数。
async function tasks(directory: string, path: string) {
	const lease = await acquireFamily(directory, sessionId, path);
	try {
		return await lease.offline(async (copy) => {
			const storage = await openNodeSqliteStorage(copy);
			try {
				const records = await storage.scanTasks({}, 32, undefined, ctx);
				return records.items.map(({ id, kind, state, restarts }) => ({ id, kind, status: state.status, restarts }));
			} finally {
				await storage.close(ctx);
			}
		});
	} finally {
		await lease.release();
	}
}

it.each([
	["model", GenerationTask.definition.name, "model\n"],
	["tool", ToolTask.definition.name, "model\nread\n"],
] as const)(
	"%s 已发出而未结算时强退，重开不能重放、改写或认领未知效果",
	async (stage, kind, actions) => {
		const { session, directory, path, effects } = await isolated();
		await session.lifecycle.dispose();
		crash(directory, path, stage);
		const before = await tasks(directory, path);
		expect(before).toContainEqual(expect.objectContaining({ kind, status: "running" }));
		await expect(open(directory, path)).rejects.toThrow(/Unverified Durable operation/);
		expect(await tasks(directory, path)).toEqual(before);
		const history = await readDurableHistory(directory, sessionId, path);
		expect(history.flatMap((e) => (e.type === "message" ? [e.message.role] : []))).toEqual(
			stage === "model" ? ["user"] : ["user", "assistant"],
		);
		expect(await effects()).toBe(actions);
	},
	25_000,
);

it.each(["before-task", "summarizing", "written"])(
	"压缩屏障 %s 时强退：仅有唯一终态与已提交摘要时恢复，不重发",
	async (stage) => {
		const { directory, session, path, effects } = await isolated();
		expect(await session.corePorts.turnControl.prompt({ text: "seed", messageId: "seed" })).toMatchObject({
			status: "completed",
		});
		await session.lifecycle.dispose();
		crash(directory, path, stage);
		const before = await tasks(directory, path);
		const compact = before.filter((task) => task.kind === CompactionTask.definition.name);
		expect(compact.map((task) => task.status)).toEqual(
			stage === "before-task" ? [] : [stage === "written" ? "terminal" : "running"],
		);
		if (stage === "written") {
			const resumed = await open(directory, path);
			try {
				const history = resumed.historyReader.readHistory();
				expect(history.filter((entry) => entry.type === "compaction")).toMatchObject([
					{ summary: expect.stringContaining("Durable summary") },
				]);
				expect(await resumed.corePorts.turnControl.prompt({ text: "continue", messageId: "new" })).toMatchObject({
					status: "completed",
				});
			} finally {
				await resumed.lifecycle.dispose();
			}
			expect((await tasks(directory, path)).filter((task) => task.kind === CompactionTask.definition.name)).toEqual(
				compact,
			);
			expect(await effects()).toBe("model\nsummary\nmodel\n");
		} else {
			await expect(open(directory, path)).rejects.toThrow(
				stage === "before-task" ? /Unverified compaction task/ : /Unverified Durable operation/,
			);
			expect(await tasks(directory, path)).toEqual(before);
			expect(await effects()).toBe(stage === "before-task" ? "model\n" : "model\nsummary\n");
		}
	},
	25_000,
);
