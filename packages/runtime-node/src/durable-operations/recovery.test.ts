import { spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { createOperationHost, type OperationHostOptions, operationDigest } from "./index.js";

const input = { label: "render" };
const id = {
	operationId: "stable-key",
	taskId: "42",
	callId: "tool-1",
	target: "render:v1",
	digest: operationDigest(input),
};
const success = { operationId: id.operationId, status: "succeeded", output: "artifact:1" } as const;
const unknown = { operationId: id.operationId, status: "unknown" };

function isolated() {
	const directory = mkdtempSync(join(import.meta.dirname, ".operation-crash-"));
	onTestFinished(() => rmSync(directory, { force: true, recursive: true }));
	const file = join(directory, "effects");
	const proof = join(directory, "proof");
	const database = join(directory, "physical-operations", "receipts.sqlite");
	writeFileSync(file, "");
	const issue = () => appendFileSync(file, "issued\n", { flush: true });
	let provision = true;
	const open = (options?: Partial<OperationHostOptions>) => {
		const host = createOperationHost({
			directory,
			provision,
			family: "fixture",
			subject: "owner",
			epoch: 2,
			currentEpoch: () => 2,
			authorize: () => true,
			async execute() {
				issue();
				return success.output;
			},
			...options,
		});
		provision = false;
		onTestFinished(() => host.close());
		return host;
	};
	function sql(text: string) {
		const db = new DatabaseSync(database);
		try {
			db.exec(text);
		} finally {
			db.close();
		}
	}
	// 用真实子进程强退，不运行 close/finally，模拟磁盘只留下各阶段已提交的内容。
	function crash(stage: string) {
		const script = `
			import { appendFileSync, writeFileSync } from 'node:fs';
			import { createOperationHost } from './index.ts';
			const [directory, file, proof, stage, raw] = process.argv.slice(1);
			const { id, input, provision } = JSON.parse(raw);
			const host = createOperationHost({
				directory, provision, family: 'fixture', subject: 'owner', epoch: 1, currentEpoch: () => 1,
				authorize: () => true,
				async execute(identity) {
					if (stage === 'admitted') process.exit(77);
					appendFileSync(file, 'issued\\n', {flush:true});
					if (stage === 'effect') process.exit(77);
					writeFileSync(proof, JSON.stringify(identity), {flush:true, flag:'wx'});
					if (stage === 'proof') process.exit(77);
					return 'artifact:1';
				}
			});
			if (stage === 'intent') process.exit(77);
			if (stage === 'cancel') {
				const receipt = await host.cancel(id);
				process.exit(receipt.status === 'unknown' ? 77 : 78);
			}
			const result = await host.start(id, input);
			if (stage === 'duplicate' && result.status === 'unknown') process.exit(77);
			if (stage === 'committed' && result.status === 'succeeded') process.exit(77);
			process.exit(78);`;
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"-e",
				script,
				directory,
				file,
				proof,
				stage,
				JSON.stringify({ id, input, provision }),
			],
			{ cwd: import.meta.dirname, env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8", timeout: 10_000 },
		);
		if (result.error) throw result.error;
		expect(result.status, result.stderr).toBe(77);
		provision = false;
	}
	return { open, crash, effects: () => readFileSync(file, "utf8"), proof, issue, database, sql };
}

it.each(["intent", "admitted", "effect", "proof", "committed"])(
	"在 %s 时强退后，重连按原键裁决且绝不补发未知效果",
	async (stage) => {
		const { open, crash, proof, effects } = isolated();
		crash(stage);
		const host = open();
		if (stage === "intent") {
			expect(await host.get(id)).toEqual({ operationId: id.operationId, status: "not_found" });
			await expect(open({ authorize: () => false }).start(id, input)).rejects.toThrow("operation_revoked");
			expect(effects()).toBe("");
			expect(await host.start(id, input)).toEqual(success);
		} else if (stage === "committed") {
			expect(await host.get(id)).toEqual(success);
		} else {
			expect(await host.get(id)).toEqual(unknown);
			expect(await host.start(id, input)).toEqual(unknown);
		}
		host.close();
		if (stage === "proof") {
			const external = open({
				async lookup(identity) {
					if (!existsSync(proof) || readFileSync(proof, "utf8") !== JSON.stringify(identity))
						return { status: "unknown" };
					return success;
				},
			});
			expect(await external.get(id)).toEqual(success);
			external.close();
		}
		const expected = stage === "admitted" || stage === "effect" ? unknown : success;
		const reopened = open();
		expect(await reopened.start(id, input)).toEqual(expected);
		expect(await reopened.get(id)).toEqual(expected);
		expect(effects()).toBe(stage === "admitted" ? "" : "issued\n");
	},
);

it("两进程同时持有连接，另一进程在原操作结算前不重发也不伪造 running", async () => {
	const { open, crash, effects } = isolated();
	const host = open();
	const first = host.start(id, input);
	crash("duplicate");
	expect(await first).toEqual(success);
	expect(await open().get(id)).toEqual(success);
	expect(effects()).toBe("issued\n");
});

it("另一进程在审批期间请求取消，原进程批准返回后不能再发起操作", async () => {
	const { open, crash, effects } = isolated();
	const host = open({ approve: async () => true });
	const first = host.start(id, input);
	crash("cancel");
	const result = await first;
	expect(effects()).toBe("");
	expect(result).toEqual({ operationId: id.operationId, status: "cancelled" });
	expect(await open().get(id)).toEqual(result);
});

it("外部调用超时不泄露异常或重发；没有原始凭证不能认领成功", async () => {
	const { open, issue, effects } = isolated();
	const host = open({
		async execute() {
			issue();
			throw new Error("private timeout details");
		},
	});
	expect(await host.start(id, input)).toEqual(unknown);
	host.close();
	const reopened = open({
		async lookup() {
			throw new Error("private query details");
		},
	});
	expect(await reopened.start(id, input)).toEqual(unknown);
	expect(await reopened.get(id)).toEqual(unknown);
	const wrongReceipt = open({ lookup: async () => ({ ...success, operationId: "another" }) });
	expect(await wrongReceipt.get(id)).toEqual(unknown);
	expect(await open().get(id)).toEqual(unknown);
	expect(effects()).toBe("issued\n");
});

it.each(["INSERT", "UPDATE"])("SQLite 拒绝 %s 时不返回成功，重开不重复产生效果", async (phase) => {
	const { open, effects, sql } = isolated();
	const host = open();
	sql(`CREATE TRIGGER fail BEFORE ${phase} ON operations BEGIN SELECT RAISE(ABORT, 'denied'); END;`);
	await expect(host.start(id, input)).rejects.toThrow("denied");
	host.close();
	sql("DROP TRIGGER fail");
	const reopened = open();
	if (phase === "INSERT") {
		expect(effects()).toBe("");
		expect(await reopened.get(id)).toMatchObject({ status: "not_found" });
		expect(await reopened.start(id, input)).toEqual(success);
	} else {
		expect(await reopened.start(id, input)).toEqual(unknown);
	}
	expect(effects()).toBe("issued\n");
});

it("整个收据子目录丢失，重连同键不得重建空库或再次执行", async () => {
	const { open, effects, database } = isolated();
	const host = open();
	expect(await host.start(id, input)).toEqual(success);
	host.close();
	rmSync(dirname(database), { recursive: true });
	const reconnect = async () => open().start(id, input);
	const result = await Promise.allSettled([reconnect()]);
	expect(effects()).toBe("issued\n");
	expect(result[0].status).toBe("rejected");
	expect(() => open({ provision: true })).toThrow();
	expect(existsSync(dirname(database))).toBe(false);
});

it("重开绝不隐式建库，首次建库授权不能覆盖现有库或接纳同版本替代库", async () => {
	const { open, database, effects } = isolated();
	expect(() => open({ provision: false })).toThrow();
	expect(existsSync(dirname(database))).toBe(false);
	const host = open();
	expect(await host.start(id, input)).toEqual(success);
	host.close();
	expect(() => open({ provision: true })).toThrow();
	const other = isolated();
	other.open().close();
	copyFileSync(other.database, database);
	expect(() => open()).toThrow("operation_store_changed");
	expect(effects()).toBe("issued\n");
});

it("关闭连接不等待悬挂查询，先释放原库，再来的异常不能影响新连接", async () => {
	const { open } = isolated();
	const diagnostics: unknown[] = [];
	const log = (record: unknown) => diagnostics.push(record);
	const audit = channel("tengen.runtime-node.operation");
	audit.subscribe(log);
	onTestFinished(() => {
		audit.unsubscribe(log);
	});
	const host = open({
		async execute() {
			return { status: "unknown" };
		},
	});
	expect(await host.start(id, input)).toEqual(unknown);
	host.close();
	let fail!: (reason: Error) => void;
	const query = new Promise<never>((_, reject) => {
		fail = reject;
	});
	const inspect = vi.spyOn(DatabaseSync.prototype, "prepare");
	let lookupSignal: AbortSignal | undefined;
	const reader = open({
		lookup: (_, signal) => {
			lookupSignal = signal;
			return query;
		},
	});
	const readerDb = inspect.mock.contexts[0];
	inspect.mockRestore();
	if (!(readerDb instanceof DatabaseSync)) throw new Error("Missing SQLite handle");
	const waiting = reader.get(id);
	const result = Promise.allSettled([waiting]);
	reader.close();
	await setImmediate();
	const released = !readerDb.isOpen;
	fail(new Error("late response"));
	expect(await result).toMatchObject([{ status: "rejected", reason: new Error("operation_revoked") }]);
	expect(released).toBe(true);
	expect(lookupSignal?.aborted).toBe(true);
	await setImmediate();
	expect(diagnostics).toEqual([{ reason: "retired_lookup_failed" }]);
	expect(await open().get(id)).toEqual(unknown);
});

it("已登记的私有目录缺库或版本不兼容时不创建新收据库", async () => {
	const { open, effects, sql, database } = isolated();
	const host = open();
	expect(await host.start(id, input)).toEqual(success);
	host.close();
	sql("PRAGMA user_version = 2");
	expect(() => open()).toThrow("operation_store_incompatible");
	unlinkSync(database);
	expect(() => open()).toThrow(/ENOENT/);
	expect(existsSync(database)).toBe(false);
	expect(effects()).toBe("issued\n");
});
