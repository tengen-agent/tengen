import { expect, it, onTestFinished, vi } from "vitest";
import { trusted } from "./fixture.js";
import { createDurableLoopback, createDurablePeer, type DurableTransport } from "./index.js";

const id = { operationId: "op", taskId: "task", callId: "call", target: "target", digest: "1".repeat(64) };
const start = { ...id, input: null };
const publisher = { ...trusted, role: "worker", peer: "control" } as const;
const subscriber = { ...trusted, role: "control", peer: "worker" } as const;
const observe = { streamId: "same", window: 4 };
const snapshot = () => ({ mode: "snapshot" as const, position: 0, snapshot: [] });

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => {
		resolve = release;
	});
	return { promise, resolve };
}

it.each(["dynamic", "missing", "failed"])(
	"保留连接时撤销业务授权，同请求回放不得泄露旧操作结果或制品（%s）",
	async (policy) => {
		const [a, b] = createDurableLoopback();
		let granted = true;
		let effects = 0;
		const read = () => {
			if (!granted) throw new Error("revoked");
			return { operationId: "op", status: "succeeded", output: "private-result" };
		};
		const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: a });
		onTestFinished(() => worker.close());
		createDurablePeer({
			...trusted,
			role: "host",
			peer: "worker",
			transport: b,
			authorizeReplay:
				policy === "missing"
					? undefined
					: (_method, params, context) => {
							if (policy === "failed") throw new Error("policy unavailable");
							return (
								granted &&
								context.subject === trusted.subject &&
								"operationId" in params &&
								params.operationId === id.operationId
							);
						},
			handlers: {
				"operation.start": () => {
					effects++;
					return read();
				},
				"operation.cancel": read,
				"operation.get": read,
				"output.read": ({ reference }) => ({ reference, next: 14, data: read().output, eof: true }),
			},
		});
		await worker.connect();
		const requests = [
			() => worker.request("operation.start", start, { requestId: "start" }),
			() => worker.request("operation.get", id, { requestId: "get" }),
			() => worker.request("operation.cancel", id, { requestId: "cancel" }),
			() => worker.request("output.read", { ...id, reference: "ref", cursor: 0, limit: 14 }, { requestId: "read" }),
		];
		for (const request of requests) expect(JSON.stringify(await request())).toContain("private-result");
		if (policy === "dynamic") {
			for (const request of requests) expect(JSON.stringify(await request())).toContain("private-result");
		}
		granted = false;
		const repeated = await Promise.allSettled(requests.map((request) => request()));
		expect(repeated.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
		for (const result of repeated)
			expect(result).toMatchObject({ status: "rejected", reason: { code: "forbidden", source: "host" } });
		expect(JSON.stringify(repeated)).not.toContain("private-result");
		expect(effects).toBe(1);
		expect(worker.signal.aborted).toBe(false);
	},
);

it("旧 detach 晚于新同名 observe 到达时，不能拆掉新订阅或触发其清理", async () => {
	const [a, b] = createDurableLoopback();
	let late = "";
	const transport: DurableTransport = {
		...a,
		send(data) {
			if (JSON.parse(data).method === "detach") late = data;
			else a.send(data);
		},
	};
	const seen: string[] = [];
	let released = 0;
	const control = createDurablePeer({
		...subscriber,
		transport,
		onGap: (name) => seen.push(`gap:${name}`),
		onEvent: ({ eventId }) => {
			seen.push(eventId);
		},
	});
	onTestFinished(() => control.close());
	const worker = createDurablePeer({
		...publisher,
		transport: b,
		handlers: {
			observe: snapshot,
			detach: () => {
				released++;
				return { accepted: true };
			},
		},
	});
	await control.connect();
	await control.request("observe", observe);
	const delayed = control.request("detach", { streamId: "same" });
	await control.request("observe", observe);
	a.send(late);
	await expect(delayed).rejects.toMatchObject({ code: "revoked", source: "worker" });
	expect(worker.publish({ kind: "terminal", eventId: "new", position: 1, body: "done" })).toBe(true);
	await control.request("drain", {});
	expect(seen).toEqual(["new"]);
	expect(released).toBe(0);
});

it("重提旧 detach 请求键不能提前在本端拆掉新同名流", async () => {
	const [a, b] = createDurableLoopback();
	const seen: string[] = [];
	const control = createDurablePeer({
		...subscriber,
		transport: a,
		onGap: (name) => seen.push(`gap:${name}`),
		onEvent: ({ eventId }) => {
			seen.push(eventId);
		},
	});
	onTestFinished(() => control.close());
	const worker = createDurablePeer({ ...publisher, transport: b, handlers: { observe: snapshot } });
	const detach = () => control.request("detach", { streamId: "same" }, { requestId: "original-detach" });
	await control.connect();
	await control.request("observe", observe);
	await detach();
	await control.request("observe", observe);
	await expect(detach()).rejects.toMatchObject({ code: "conflict" });
	expect(worker.publish({ kind: "terminal", eventId: "new", position: 1, body: "done" })).toBe(true);
	await control.request("drain", {});
	expect(seen).toEqual(["new"]);
});

it("committed 回调中同位置续订，不能吞掉同位置的 terminal", async () => {
	const [a, b] = createDurableLoopback();
	const seen: string[] = [];
	const attempted = gate();
	const control = createDurablePeer({
		...subscriber,
		transport: a,
		onGap: (name) => seen.push(`gap:${name}`),
		async onEvent(event) {
			seen.push(event.kind);
			if (event.kind === "committed") {
				try {
					await control.request("observe", { ...observe, after: 1 });
				} catch (reason) {
					expect(reason).toMatchObject({ code: "busy" });
				} finally {
					attempted.resolve();
				}
			}
		},
	});
	onTestFinished(() => control.close());
	const worker = createDurablePeer({
		...publisher,
		transport: b,
		handlers: {
			observe: ({ after }) => (after === undefined ? snapshot() : { mode: "resume", position: after }),
		},
	});
	await control.connect();
	await control.request("observe", observe);
	worker.publish({ kind: "committed", eventId: "c", position: 1, body: "answer" });
	worker.publish({ kind: "terminal", eventId: "t", position: 1, body: "done" });
	await attempted.promise;
	await control.request("drain", {});
	expect(seen).toEqual(["committed", "terminal"]);
});

it("64 个处理器超时后仍在运行，查询和取消保有控制配额", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const [a, b] = createDurableLoopback();
	const release = gate();
	let started = 0;
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: a });
	onTestFinished(() => {
		release.resolve();
		worker.close();
		vi.useRealTimers();
	});
	createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: {
			"operation.start": async ({ operationId }) => {
				started++;
				await release.promise;
				return { operationId, status: "succeeded" };
			},
			"operation.cancel": ({ operationId }) => ({ operationId, status: "cancelled" }),
			"operation.get": ({ operationId }) => ({ operationId, status: "running" }),
		},
	});
	await worker.connect();
	const waiting = Promise.allSettled(
		Array.from({ length: 64 }, (_, i) =>
			worker.request("operation.start", { ...start, operationId: `op-${i}` }, { deadline: Date.now() + 50 }),
		),
	);
	// 本端等待未超时、对端处理器满载时，双向配额都应允许控制消息。
	expect(await worker.request("operation.get", id)).toEqual({ operationId: "op", status: "running" });
	expect(await worker.request("operation.cancel", id)).toEqual({ operationId: "op", status: "cancelled" });
	await vi.advanceTimersByTimeAsync(51);
	expect((await waiting).every((result) => result.status === "rejected")).toBe(true);
	expect(started).toBe(64);
	await expect(worker.request("operation.start", start)).rejects.toMatchObject({ code: "busy" });
	expect(await worker.request("operation.get", id)).toEqual({ operationId: "op", status: "running" });
	expect(await worker.request("operation.cancel", id)).toEqual({ operationId: "op", status: "cancelled" });
});

it("旧 observe 请求送达前同名订阅已完成，不能覆盖新流", async () => {
	const [a, b] = createDurableLoopback();
	const seen: string[] = [];
	let withheld = "";
	const control = createDurablePeer({
		...subscriber,
		transport: {
			...a,
			send(data) {
				if (JSON.parse(data).requestId === "a") withheld = data;
				else a.send(data);
			},
		},
		onGap: (name) => seen.push(`gap:${name}`),
		onEvent: (event) => {
			seen.push(event.eventId);
		},
	});
	onTestFinished(() => control.close());
	const worker = createDurablePeer({ ...publisher, transport: b, handlers: { observe: snapshot } });
	await control.connect();
	const older = control.request("observe", observe, { requestId: "a" });
	await control.request("observe", observe, { requestId: "b" });
	a.send(withheld);
	await expect(older).rejects.toMatchObject({ code: "revoked" });
	expect(worker.publish({ kind: "terminal", eventId: "b", position: 1, body: "done" })).toBe(true);
	await control.request("drain", {});
	expect(seen).toEqual(["b"]);
});

it.each([1, 2])("observe 成功响应晚于事件，窗口 %i 内按快照后顺序消费，超窗则重取终态快照", async (window) => {
	const [a, b] = createDurableLoopback();
	const captured = gate();
	const terminal = gate();
	let withheld = "";
	let position = 0;
	const seen: string[] = [];
	const control = createDurablePeer({
		...subscriber,
		transport: a,
		onGap: (name) => seen.push(`gap:${name}`),
		onEvent: (event) => {
			seen.push(event.eventId);
			if (event.kind === "terminal") terminal.resolve();
		},
	});
	onTestFinished(() => control.close());
	const worker = createDurablePeer({
		...publisher,
		transport: {
			...b,
			send(data) {
				if (JSON.parse(data).requestId === "first") {
					withheld = data;
					captured.resolve();
				} else b.send(data);
			},
		},
		handlers: { observe: () => ({ mode: "snapshot", position, snapshot: position ? ["done"] : [] }) },
	});
	await control.connect();
	const first = control.request("observe", { ...observe, window }, { requestId: "first" });
	await captured.promise;
	position = 1;
	expect(worker.publish({ kind: "committed", eventId: "c", position, body: "reply" })).toBe(true);
	expect(worker.publish({ kind: "terminal", eventId: "t", position, body: "done" })).toBe(window === 2);
	b.send(withheld);
	if (window === 2) {
		seen.push((await first).mode);
		await terminal.promise;
		expect(seen).toEqual(["snapshot", "c", "t"]);
		return;
	}
	await expect(first).rejects.toMatchObject({ code: "snapshot_required" });
	expect(seen).toEqual(["gap:same"]);
	await expect(control.request("observe", { ...observe, after: 0 })).rejects.toMatchObject({
		code: "snapshot_required",
	});
	expect(await control.request("observe", observe)).toEqual({ mode: "snapshot", position: 1, snapshot: ["done"] });
});

it("挂起的 output.read 在断连时释放协议等待，晚到制品不再交付", async () => {
	const [a, b] = createDurableLoopback();
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: a });
	const entered = gate();
	const release = gate();
	let signal: AbortSignal | undefined;
	createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: {
			"output.read": async ({ reference }, context) => {
				signal = context.signal;
				entered.resolve();
				await release.promise;
				return { reference, data: "late", next: 4, eof: true };
			},
		},
	});
	await worker.connect();
	const result = worker.request("output.read", { ...id, reference: "ref", cursor: 0, limit: 4 });
	await entered.promise;
	worker.close();
	await expect(result).rejects.toMatchObject({ code: "disconnected" });
	expect(signal?.aborted).toBe(true);
	release.resolve();
});

it("只读 get 占满查询槽后超时释放，不把挂起的物理取消报告为已停止", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	const [a, b] = createDurableLoopback();
	const worker = createDurablePeer({ ...trusted, role: "worker", peer: "host", transport: a });
	const release = gate();
	onTestFinished(() => {
		release.resolve();
		worker.close();
		vi.useRealTimers();
	});
	let waiting = true;
	const readSignals: AbortSignal[] = [];
	let cancelCount = 0;
	createDurablePeer({
		...trusted,
		role: "host",
		peer: "worker",
		transport: b,
		handlers: {
			"operation.get": async ({ operationId }, ctx) => {
				if (waiting) {
					readSignals.push(ctx.signal);
					await release.promise;
				}
				return { operationId, status: "running" };
			},
			"operation.cancel": async ({ operationId }) => {
				cancelCount++;
				await release.promise;
				return { operationId, status: "cancelled" };
			},
		},
	});
	await worker.connect();
	const deadline = Date.now() + 100;
	const queries = Promise.allSettled(
		Array.from({ length: 72 }, () => worker.request("operation.get", id, { deadline })),
	);
	const cancel = expect(worker.request("operation.cancel", id, { requestId: "stop", deadline })).rejects.toMatchObject(
		{ code: "expired" },
	);
	await vi.advanceTimersByTimeAsync(101);
	await cancel;
	expect((await queries).every((result) => result.status === "rejected")).toBe(true);
	waiting = false;
	expect(await worker.request("operation.get", id)).toEqual({ operationId: "op", status: "running" });
	expect(readSignals).toHaveLength(72);
	expect(readSignals.every((signal) => signal.aborted)).toBe(true);
	expect(cancelCount).toBe(1);
});

for (const method of ["drain", "close"] as const) {
	it(`${method} 永不响应时，期限届满释放临时屏障，迟到接受不能关闭新轮`, async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const [a, b] = createDurableLoopback();
		const control = createDurablePeer({ ...subscriber, transport: a });
		const release = gate();
		onTestFinished(() => {
			release.resolve();
			control.close();
			vi.useRealTimers();
		});
		createDurablePeer({
			...publisher,
			transport: b,
			handlers: {
				[method]: async () => {
					await release.promise;
					return { accepted: true };
				},
				submit: ({ messageId }) => ({ submissionId: messageId, accepted: true }),
			},
		});
		await control.connect();
		const expired = expect(control.request(method, {}, { deadline: Date.now() + 100 })).rejects.toMatchObject({
			code: "expired",
		});
		const submit = () => control.request("submit", { messageId: "next", input: null });
		await expect(submit()).rejects.toMatchObject({ code: "not_ready" });
		await vi.advanceTimersByTimeAsync(101);
		await expired;
		expect(await submit()).toEqual({ submissionId: "next", accepted: true });
		release.resolve();
		await vi.advanceTimersByTimeAsync(1);
		expect(await submit()).toEqual({ submissionId: "next", accepted: true });
	});
	it.each(["reject", "decline"])(`${method} %s 后恢复准入`, async (fault) => {
		const [a, b] = createDurableLoopback();
		const control = createDurablePeer({ ...subscriber, transport: a });
		onTestFinished(() => control.close());
		createDurablePeer({
			...publisher,
			transport: b,
			handlers: {
				[method]: async () => {
					if (fault === "reject") throw new Error("unavailable");
					return { accepted: false };
				},
				submit: ({ messageId }) => ({ submissionId: messageId, accepted: true }),
			},
		});
		await control.connect();
		if (fault === "reject") await expect(control.request(method, {})).rejects.toMatchObject({ code: "failed" });
		else expect(await control.request(method, {})).toEqual({ accepted: false });
		expect(await control.request("submit", { messageId: "next", input: "hi" })).toEqual({
			submissionId: "next",
			accepted: true,
		});
	});
}
