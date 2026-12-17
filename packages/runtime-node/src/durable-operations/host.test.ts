import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { createOperationHost, type OperationHostOptions, type OperationOutcome, operationDigest } from "./index.js";

const input = { args: [{ z: 2, a: 1 }], output: "private-input" };
const id = { operationId: "op-1", taskId: "t-1", callId: "c-1", target: "renderer:v1", digest: operationDigest(input) };
const done = { operationId: id.operationId, status: "succeeded", output: "artifact:1" } as const;

function gate<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

function fixture() {
	const directory = mkdtempSync(join(import.meta.dirname, ".operations-"));
	const file = join(directory, "effects");
	writeFileSync(file, "");
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	let epoch = 1;
	let provision = true;
	const effect = () => appendFileSync(file, "issued\n", { flush: true });
	const open = (options?: Partial<OperationHostOptions>) => {
		const host = createOperationHost({
			provision,
			directory,
			family: "f-1",
			subject: "s-1",
			epoch,
			currentEpoch: () => epoch,
			authorize: () => true,
			async execute() {
				effect();
				return done.output;
			},
			...options,
		});
		provision = false;
		onTestFinished(() => host.close());
		return host;
	};
	return { open, effect, effects: () => readFileSync(file, "utf8"), directory, next: () => ++epoch };
}

it("按最终参数登记一次，重连后重提与取消只返回已保存的原结果", async () => {
	const { open, effects, directory, next } = fixture();
	const host = open();
	expect(await host.get(id)).toEqual({ operationId: id.operationId, status: "not_found" });
	expect(await host.start(id, input)).toEqual(done);
	host.close();
	next();
	const reopened = open();
	expect(await reopened.get(id)).toEqual(done);
	expect(await reopened.start(id, { output: input.output, args: [{ a: 1, z: 2 }] })).toEqual(done);
	expect(await reopened.cancel(id)).toEqual(done);
	await expect(host.get(id)).rejects.toThrow("operation_revoked");
	expect(effects()).toBe("issued\n");
	expect(readFileSync(join(directory, "physical-operations", "receipts.sqlite")).includes(input.output)).toBe(false);
});

it("拒绝改参、换键、跨主体查询及复用旧目标，没有第二次外部效果", async () => {
	const { open, effects } = fixture();
	const host = open();
	await expect(host.start(id, { changed: true })).rejects.toThrow("operation_digest_mismatch");
	expect(effects()).toBe("");
	expect(await host.start(id, input)).toEqual(done);
	await expect(host.start({ ...id, operationId: "new" }, input)).rejects.toThrow("operation_identity_conflict");
	const changed = { ...id, digest: operationDigest({ changed: true }) };
	await expect(host.start(changed, { changed: true })).rejects.toThrow("operation_identity_conflict");
	for (const change of [{ taskId: "other" }, { callId: "other" }, { target: "renderer:v2" }]) {
		await expect(host.cancel({ ...id, ...change })).rejects.toThrow("operation_identity_conflict");
	}
	await expect(open({ subject: "s-2" }).start(id, input)).rejects.toThrow("operation_identity_conflict");
	await expect(open({ family: "f-2" }).get(id)).rejects.toThrow("operation_identity_conflict");
	const noRead = open({ authorize: (_, action) => action !== "get" });
	await expect(noRead.cancel(id)).rejects.toThrow("operation_revoked");
	await expect(noRead.start(id, input)).rejects.toThrow("operation_revoked");
	expect(effects()).toBe("issued\n");
});

it("稳定摘要对嵌套对象键排序，数组保序，拒绝非 JSON 与非法标识", async () => {
	const canonical = `{"10":true,"2":[{"a":1,"b":2},null,false]}`;
	expect(operationDigest({ 2: [{ b: 2, a: 1 }, null, false], 10: true })).toBe(
		createHash("sha256").update(canonical).digest("hex"),
	);
	expect(operationDigest([1, 2])).not.toBe(operationDigest([2, 1]));
	for (const invalid of [undefined, Number.NaN, Infinity, new Date(), Array(2), { a: undefined }]) {
		expect(() => operationDigest(invalid)).toThrow("invalid_operation_input");
	}
	const { open, effects } = fixture();
	const host = open();
	await expect(host.start({ ...id, taskId: "" }, input)).rejects.toThrow("invalid_operation_identity");
	await expect(host.get({ ...id, digest: "f".repeat(63) })).rejects.toThrow("invalid_operation_identity");
	expect(effects()).toBe("");
});

it("审批绑定不可变快照；等待时重提不再发出操作，外部改参不改变实际执行", async () => {
	const { open, effects, effect } = fixture();
	const approval = gate<boolean>();
	const draft = structuredClone(input);
	const original = { ...id };
	const host = open({
		approve: async (_, data) => {
			(data as typeof input).args[0].a = 100;
			return approval.promise;
		},
		async execute(identity, data) {
			effect();
			return `${identity.target}:${operationDigest(data)}`;
		},
	});
	const first = host.start(original, draft);
	draft.args[0].a = 10;
	original.target = "other";
	expect(await open().start(id, input)).toEqual({ operationId: id.operationId, status: "running" });
	expect(effects()).toBe("");
	approval.resolve(true);
	expect(await first).toEqual({ ...done, output: `${id.target}:${id.digest}` });
	expect(effects()).toBe("issued\n");
});

it.each(["withdraw", "replace", "close", "cancel"])("审批中 %s 后，迟到批准不执行", async (event) => {
	const { open, next, effects } = fixture();
	const approval = gate<boolean>();
	let allowed = true;
	const host = open({ authorize: () => allowed, approve: () => approval.promise });
	const waiting = host.start(id, input);
	if (event === "withdraw") allowed = false;
	if (event === "replace") next();
	if (event === "close") host.close();
	if (event === "cancel") expect(await host.cancel(id)).toMatchObject({ status: "running" });
	approval.resolve(true);
	if (event === "cancel") expect(await waiting).toMatchObject({ status: "cancelled" });
	else await expect(waiting).rejects.toThrow("operation_revoked");
	expect(await open().get(id)).toMatchObject({ status: event === "cancel" ? "cancelled" : "failed" });
	expect(effects()).toBe("");
});

it("断连不终止物理操作，新连接可请求取消但不能覆盖先完成的成功结果", async () => {
	const { open, effects, effect, next } = fixture();
	const completion = gate<string>();
	let stopped = 0;
	const host = open({
		async execute(_, __, signal) {
			signal.addEventListener("abort", () => stopped++);
			effect();
			return completion.promise;
		},
	});
	const first = host.start(id, input);
	host.close();
	next();
	const fresh = open();
	expect(stopped).toBe(0);
	expect(await fresh.start(id, input)).toMatchObject({ status: "running" });
	expect(await fresh.cancel(id)).toMatchObject({ status: "running" });
	expect(await fresh.cancel(id)).toMatchObject({ status: "running" });
	expect(stopped).toBe(1);
	completion.resolve(done.output);
	await expect(first).rejects.toThrow("operation_revoked");
	expect(await fresh.get(id)).toEqual(done);
	expect(effects()).toBe("issued\n");
});

it("硬撤权通知执行端，原连接不能获得结果；仅在核实已停止后给新持有者返回取消", async () => {
	const { open, effects, next } = fixture();
	const revoke = new AbortController();
	const host = open({
		signal: revoke.signal,
		execute: async (_, __, signal) =>
			new Promise<OperationOutcome>((resolve) => {
				signal.addEventListener("abort", () => resolve({ status: "cancelled" }));
			}),
	});
	const first = host.start(id, input);
	revoke.abort();
	await expect(first).rejects.toThrow("operation_revoked");
	await expect(host.get(id)).rejects.toThrow("operation_revoked");
	next();
	expect(await open().start(id, input)).toEqual({ operationId: id.operationId, status: "cancelled" });
	expect(effects()).toBe("");
});

it("外部取消回执丢失后不再次发起，乱序返回不能覆盖已核实的终态", async () => {
	const { open, effect, effects } = fixture();
	const stale = gate<OperationOutcome>();
	const host = open({
		async execute() {
			effect();
			return { status: "running" };
		},
		async cancelExternal() {
			effect();
			throw new Error("receipt lost");
		},
		lookup: () => stale.promise,
	});
	expect(await host.start(id, input)).toMatchObject({ status: "running" });
	expect(await host.cancel(id)).toMatchObject({ status: "unknown" });
	const late = host.cancel(id);
	const fresh = open({ lookup: async () => ({ status: "cancelled" }) });
	expect(await fresh.get(id)).toMatchObject({ status: "cancelled" });
	stale.resolve({ status: "succeeded", output: "late" });
	expect(await late).toEqual({ operationId: id.operationId, status: "cancelled" });
	expect(effects()).toBe("issued\nissued\n");
});

it.each(["get", "cancel"] as const)("%s 上游截止时释放只读查询，迟到结果不能落库", async (action) => {
	const { open } = fixture();
	const late = gate<OperationOutcome>();
	const deadline = new AbortController();
	let query: AbortSignal | undefined;
	const host = open({
		execute: async () => ({ status: "running" }),
		lookup: (_, signal) => {
			query = signal;
			return late.promise;
		},
	});
	await host.start(id, input);
	const pending = host[action](id, deadline.signal);
	deadline.abort();
	const result = await Promise.race([pending, setImmediate("still waiting")]);
	late.resolve(done);
	await pending;
	expect(result).toEqual({ operationId: id.operationId, status: "unknown" });
	expect(query?.aborted).toBe(true);
	expect(await open().get(id)).toMatchObject({ status: "unknown" });
});

it("未提供上游信号时，查询也受 30 秒上限约束", async () => {
	const { open } = fixture();
	const late = gate<OperationOutcome>();
	const host = open({ execute: async () => ({ status: "running" }), lookup: () => late.promise });
	await host.start(id, input);
	vi.useFakeTimers();
	try {
		const pending = host.get(id);
		await vi.advanceTimersByTimeAsync(30_000);
		const result = await Promise.race([pending, setImmediate("still waiting")]);
		late.resolve(done);
		await pending;
		expect(result).toMatchObject({ status: "unknown" });
	} finally {
		vi.useRealTimers();
	}
});

it("过期请求不派发取消，已发出的停止仍按原操作物理回执结算", async () => {
	const { open, effect, effects } = fixture();
	const receipt = gate<OperationOutcome>();
	const host = open({
		execute: async () => ({ status: "running" }),
		cancelExternal: async () => {
			effect();
			return receipt.promise;
		},
	});
	await host.start(id, input);
	expect(await host.cancel(id, AbortSignal.abort())).toMatchObject({ status: "unknown" });
	expect(effects()).toBe("");
	const deadline = new AbortController();
	const pending = host.cancel(id, deadline.signal);
	deadline.abort();
	expect(await open().get(id)).toMatchObject({ status: "unknown" });
	receipt.resolve(done);
	expect(await pending).toEqual(done);
	expect(await open().get(id)).toEqual(done);
	expect(effects()).toBe("issued\n");
});

it("旧代次查询的迟到回执不能写入新连接，丢失证据保持未知", async () => {
	const { open, next, effects } = fixture();
	const stale = gate<OperationOutcome>();
	const old = open({ execute: async () => "x".repeat(16 * 1024 + 1), lookup: () => stale.promise });
	expect(await old.start(id, input)).toMatchObject({ status: "unknown" });
	const late = old.get(id);
	next();
	stale.resolve(done);
	await expect(late).rejects.toThrow("operation_revoked");
	expect(await open().start(id, input)).toEqual({ operationId: id.operationId, status: "unknown" });
	expect(effects()).toBe("");
});
