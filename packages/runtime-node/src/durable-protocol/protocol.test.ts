import { fork } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, onTestFinished } from "vitest";
import { createDurableIpc, createDurableLoopback, createDurablePeer, type DurableTransport } from "../durable.js";
import { fixture, trusted } from "./fixture.js";

const identity = { operationId: "op", taskId: "task", callId: "call", target: "target", digest: "a".repeat(64) };
const start = { ...identity, input: { item: 1 } };

function transport(kind: "loopback" | "ipc", mode: string): DurableTransport {
	if (kind === "loopback") {
		const [client, remote] = createDurableLoopback();
		const peer = fixture(remote, mode);
		onTestFinished(() => peer.close());
		return client;
	}
	const child = fork(new URL("./fixture.ts", import.meta.url), [mode], {
		execArgv: ["--import", "tsx"],
		env: { SystemRoot: process.env.SystemRoot },
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exited = once(child, "exit");
	onTestFinished(async () => {
		if (child.connected) child.disconnect();
		await exited;
		expect(child.exitCode).toBe(0);
	});
	return createDurableIpc(child);
}

for (const kind of ["loopback", "ipc"] as const) {
	describe(kind, () => {
		it("待就绪后按可信身份受理，按原请求回执去重，取消不覆盖终态，输出按作用域和游标读取", async () => {
			const worker = createDurablePeer({
				...trusted,
				transport: transport(kind, "operations"),
				role: "worker",
				peer: "host",
				required: ["operation.start", "operation.get"],
			});
			await expect(worker.request("operation.start", start)).rejects.toMatchObject({ code: "not_ready" });
			await worker.connect();
			const original = await worker.request("operation.start", start, { requestId: "r" });
			expect(original).toEqual({ operationId: "op", status: "accepted", output: "family:principal:2:task" });
			expect(await worker.request("operation.start", start, { requestId: "r" })).toEqual(original);
			await expect(
				worker.request("operation.start", { ...start, input: null }, { requestId: "r" }),
			).rejects.toMatchObject({ code: "conflict", source: "host" });
			await expect(worker.request("operation.start", { ...start, target: "wrong" })).rejects.toMatchObject({
				code: "invalid",
			});
			await expect(worker.request("operation.start", { ...start, target: "throw" })).rejects.toMatchObject({
				code: "failed",
				message: "Handler failed; outcome unconfirmed",
				retryable: false,
			});
			await expect(worker.request("operation.get", identity, { deadline: Date.now() - 1 })).rejects.toMatchObject({
				code: "expired",
			});
			expect(await worker.request("operation.get", identity)).toEqual({
				operationId: "op",
				status: "succeeded",
				output: "1",
			});
			expect(await worker.request("operation.cancel", identity)).toMatchObject({ status: "succeeded", output: "1" });
			const chunk = { ...identity, reference: "family:log", cursor: 0, limit: 3 };
			expect(await worker.request("output.read", chunk)).toMatchObject({ data: "abc", next: 3, eof: false });
			expect(await worker.request("output.read", { ...chunk, cursor: 3 })).toMatchObject({
				data: "def",
				next: 6,
				eof: true,
			});
			await expect(worker.request("output.read", { ...chunk, reference: "other:log" })).rejects.toMatchObject({
				code: "failed",
			});
			await expect(worker.request("operation.start", { ...start, target: "disconnect" })).rejects.toMatchObject({
				code: "disconnected",
				retryable: false,
			});
			expect(worker.signal.aborted).toBe(true);
		});

		it("运行控制、窗口内交付、慢订阅快照修复、脱离、排空和关闭", async () => {
			const events: string[] = [];
			const gaps: string[] = [];
			const runtime = createDurablePeer({
				...trusted,
				role: "control",
				peer: "worker",
				transport: transport(kind, "sessions"),
				onGap: (id) => gaps.push(id),
				onEvent(event) {
					events.push(`${event.kind}:${event.eventId}`);
				},
			});
			await runtime.connect();
			expect(await runtime.request("open", { backend: "durable", sessionId: "session" })).toEqual({
				sessionId: "session",
				position: 0,
			});
			expect(await runtime.request("observe", { streamId: "s", window: 3 })).toEqual({
				mode: "snapshot",
				snapshot: { count: 0 },
				position: 0,
			});
			expect(await runtime.request("submit", { messageId: "a", input: { text: "hi" } })).toEqual({
				submissionId: "submission:a",
				accepted: true,
			});
			expect(await runtime.request("control", { turnId: "turn", action: "stop" })).toEqual({ accepted: true });
			expect(events).toEqual(["progress:a:p", "committed:a:c", "terminal:a:t"]);
			expect(await runtime.request("observe", { streamId: "slow", window: 1, after: 1 })).toEqual({
				mode: "resume",
				position: 1,
			});
			await runtime.request("submit", { messageId: "b", input: "second" });
			expect(gaps).toEqual(["slow"]);
			await expect(runtime.request("observe", { streamId: "slow", window: 3, after: 1 })).rejects.toMatchObject({
				code: "snapshot_required",
			});
			expect(await runtime.request("observe", { streamId: "slow", window: 3 })).toEqual({
				mode: "snapshot",
				position: 2,
				snapshot: { count: 2 },
			});
			await runtime.request("detach", { streamId: "slow" });
			await runtime.request("submit", { messageId: "c", input: "detached" });
			expect(events.some((event) => event.includes(":c:"))).toBe(false);
			await runtime.request("drain", {});
			await expect(runtime.request("submit", { messageId: "d", input: null })).rejects.toMatchObject({
				code: "not_ready",
			});
			expect(await runtime.request("close", {})).toEqual({ accepted: true });
			expect(runtime.signal.aborted).toBe(true);
		});

		it("审批仅对同一身份和有效版本生效一次，改参、撤销、退休后旧批准无效", async () => {
			let current = true;
			const effects: string[] = [];
			const host = createDurablePeer({
				...trusted,
				role: "host",
				peer: "control",
				transport: transport(kind, "approval"),
				validateApproval: (approval) => current && approval.revision === "v1",
				handlers: {
					"approval.resolve": ({ approvalId, allowed }) => {
						if (allowed) effects.push(approvalId);
						return { accepted: true };
					},
				},
			});
			await host.connect();
			const item = { ...identity, approvalId: "first", deadline: Date.now() + 30_000, revision: "v1" };
			const respond = (question: string) => host.request("interaction", { interactionId: "interaction", question });
			await host.request("approval.request", item);
			await expect(respond("other")).rejects.toMatchObject({ code: "failed" });
			expect(await respond("target")).toEqual({ interactionId: "interaction", answer: "yes" });
			await expect(respond("target")).rejects.toMatchObject({ code: "failed" });
			await host.request("approval.request", { ...item, approvalId: "second" });
			await host.request("approval.retire", { ...item, approvalId: "second" });
			await expect(respond("target")).rejects.toMatchObject({ code: "failed" });
			await host.request("approval.request", { ...item, approvalId: "third" });
			current = false;
			await expect(respond("target")).rejects.toMatchObject({ code: "failed" });
			expect(effects).toEqual(["first"]);
			host.close();
		});
	});
}
