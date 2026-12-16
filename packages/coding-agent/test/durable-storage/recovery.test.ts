import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, expect, it } from "vitest";
import { approval, callId, openProbe, park } from "./probe.js";

it("MemoryStorage 审批睡眠时不执行，批准后重新检查，退休的信号不能重复执行", async () => {
	const effects: number[] = [];
	const probe = await openProbe(new MemoryStorage(), { initial: true, effect: (task) => effects.push(task) });
	const { harness } = probe;
	try {
		const { task, submission } = await park(probe);
		expect(probe.gates).toEqual(["awaiting"]);
		expect(effects).toEqual([]);
		expect(probe.calls()).toBe(1);
		expect(await harness.signal(task, approval, callId, { allow: true }, context)).toBe("delivered");
		expect((await submission.wait(context)).status).toBe("done");
		await harness.waitForIdle(context);
		expect(await harness.signal(task, approval, callId, { allow: true }, context)).toBe("closed");
		expect(probe.gates).toEqual(["awaiting", "value"]);
		expect(effects).toEqual([task]);
		expect(probe.calls()).toBe(2);
	} finally {
		await harness.close(context);
	}
});

const directories: string[] = [];
function trial() {
	const dir = mkdtempSync(join(import.meta.dirname, ".trial-"));
	directories.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const env = { SystemRoot: process.env.SystemRoot };
function run(cwd: string, action: string, noticeId?: string): unknown {
	const managed = action === "managed-crash" || action === "claim" || action === "duplicate";
	const crash = action === "crash" || action === "managed-crash";
	const worker = join(import.meta.dirname, managed ? "managed.ts" : "probe.ts");
	const child = spawnSync(process.execPath, [worker, action, ...(noticeId ? [noticeId] : [])], {
		cwd,
		env,
		encoding: "utf8",
		timeout: 10_000,
		killSignal: "SIGKILL",
	});
	if (child.error) throw child.error;
	assert.equal(child.status, crash ? 77 : 0, `${action}: ${child.signal ?? child.status} ${child.stderr}`);
	return crash ? undefined : JSON.parse(child.stdout);
}

function viewAfterExit(dir: string) {
	// 只在进程已退出时复制静止文件集，包含强退可能留下的 WAL，不在原库上探测只读。
	const copy = trial();
	for (const name of ["session.db", "session.db-wal"]) {
		const source = join(dir, name);
		if (existsSync(source)) copyFileSync(source, join(copy, name));
	}
	const view = run(copy, "view");
	expect(existsSync(join(copy, "effects"))).toBe(false);
	return view;
}

function stageApproval(dir: string) {
	const seed = run(dir, "seed");
	assert.ok(seed && typeof seed === "object" && "task" in seed && typeof seed.task === "number");
	expect(seed).toEqual({ task: seed.task, gates: ["awaiting"], calls: 1 });
	expect(run(dir, "grant")).toEqual({ result: "delivered", scheduling: "paused", gates: [], calls: 0 });
	expect(existsSync(join(dir, "effects"))).toBe(false);
	return seed.task;
}

it.each(["resume", "wait", "submit"])(
	"SQLite 重开后 %s 单独触发调度，沿用原任务只执行一次",
	(action) => {
		const dir = trial();
		const task = stageApproval(dir);
		if (action === "resume") {
			expect(viewAfterExit(dir)).toEqual({
				slot: "sleeping",
				taskState: "sleeping",
				task,
				calls: 0,
				gates: [],
				results: [],
			});
		}
		expect(run(dir, action)).toMatchObject({
			gates: ["value"],
			calls: 1,
			results: [{ task, callId, error: false, codes: [] }],
		});
		expect(readFileSync(join(dir, "effects"), "utf8")).toBe(`${task}:receipt\n`);
	},
	45_000,
);

it("重绑后即使收到已持久化的旧批准，撤权也阻断执行", () => {
	const dir = trial();
	const task = stageApproval(dir);
	expect(run(dir, "revoked")).toMatchObject({
		gates: ["value"],
		calls: 1,
		results: [{ task, callId, error: true, codes: ["blocked"] }],
	});
	expect(existsSync(join(dir, "effects"))).toBe(false);
}, 35_000);

it("非安全工具效果落盘后进程强退，重开只能关联中断，不重放、不冒充成功", () => {
	const dir = trial();
	run(dir, "crash");
	const file = join(dir, "effects");
	const original = readFileSync(file, "utf8");
	expect(original).toMatch(/^\d+:receipt\n$/);
	const task = Number(original.split(":")[0]);
	// 此窗口 LiveDoc 仍显示等待；不能用它判断外部效果是否已经发生。
	expect(viewAfterExit(dir)).toEqual({
		slot: "sleeping",
		taskState: "running",
		task,
		gates: [],
		calls: 0,
		results: [],
	});
	const results = [{ task, callId, error: true, codes: ["interrupted"] }];
	expect(run(dir, "resume")).toMatchObject({ gates: [], calls: 1, results });
	expect(viewAfterExit(dir)).toEqual({ gates: [], calls: 0, results });
	expect(readFileSync(file, "utf8")).toBe(original);
}, 45_000);

function managedCrash() {
	const dir = trial();
	run(dir, "managed-crash");
	const effects = join(dir, "effects");
	const line = readFileSync(effects, "utf8");
	expect(line).toMatch(/^[a-f0-9-]+:\d+:[a-f0-9-]+\n$/);
	const [operation, task, ticket] = line.trim().split(":");
	return { dir, operation, task: Number(task), ticket, effects, line };
}

it.each(["lost", "duplicate"])(
	"受管效果完成后强退，%s 回执场景只认领原结果一次",
	(mode) => {
		const { dir, operation, task, ticket, effects, line } = managedCrash();
		const expected = {
			task,
			outcome: "completed",
			error: false,
			output: [{ type: "text", text: ticket }],
			diagnostics: [],
		};
		expect(run(dir, "claim", mode === "duplicate" ? operation : undefined)).toEqual({ ...expected, queries: 1 });
		expect(run(dir, "duplicate", operation)).toEqual({ ...expected, queries: 0 });
		expect(readFileSync(effects, "utf8")).toBe(line);
	},
	35_000,
);

it.each(["missing", "principal", "id", "digest", "target", "unknown"])(
	"受管回执 %s 时重复通知也不能重发或伪造成功",
	(fault) => {
		const { dir, operation, task, ticket, effects, line } = managedCrash();
		const path = join(dir, `receipt-${operation}`);
		if (fault === "missing") {
			rmSync(path);
		} else {
			const record: unknown = JSON.parse(readFileSync(path, "utf8"));
			assert.ok(record && typeof record === "object" && "operation" in record);
			const op = record.operation;
			assert.ok(op && typeof op === "object" && "binding" in op && op.binding && typeof op.binding === "object");
			if (fault === "unknown") Object.assign(record, { status: "unknown" });
			else if (fault === "id") Object.assign(op, { id: "different" });
			else Object.assign(op.binding, { [fault]: "different" });
			writeFileSync(path, JSON.stringify(record));
		}
		const result = run(dir, "claim", operation);
		expect(result).toMatchObject({
			task,
			queries: 1,
			outcome: "failed",
			error: true,
			diagnostics: [
				{
					code: "tool_error",
					message: ["missing", "unknown"].includes(fault) ? "unknown_operation" : "operation_mismatch",
				},
			],
		});
		expect(JSON.stringify(result)).not.toContain(ticket);
		expect(readFileSync(effects, "utf8")).toBe(line);
	},
	25_000,
);

it("Pi 不拒绝跨进程第二次可写打开，宿主必须在打开前持有排他租约", async () => {
	const dir = trial();
	const storage = await openNodeSqliteStorage(join(dir, "session.db"));
	const { harness } = await openProbe(storage, { effect: () => assert.fail("unexpected execution") });
	try {
		// 仅证明两个可写连接都能存活；不对同一库并发提交。
		expect(run(dir, "writer")).toEqual({ readOnly: false, scheduling: "paused" });
		expect((await harness.inspect(context)).scheduling).toBe("paused");
	} finally {
		await harness.close(context);
	}
}, 15_000);
