import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	defineExtension,
	defineTool,
	hook,
	InboxDoc,
	type TaskId,
	ToolResultEntry,
	ToolTask,
	UserEntry,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { expect, it, onTestFinished } from "vitest";
import { gate } from "../durable-inbox/memory-session.js";
import { approval, callId, park } from "../durable-storage/probe.js";
import { controls, open, policy } from "./policy.js";

it("重开后 releaseInbox 回滚和成功提交都不唤醒同库其他会话，显式恢复才执行一次", async () => {
	const directory = await mkdtemp(join(import.meta.dirname, ".release-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const effects: TaskId[] = [];
	const executed = gate();
	const gates: string[] = [];
	const extension = defineExtension({
		name: "release-isolation",
		tools: [
			defineTool({
				name: "effect",
				description: "Record one effect",
				parameters: obj({}),
				replay: "unsafe",
				async execute(_, api) {
					effects.push(api.taskId);
					executed.release();
					return { output: [{ type: "text", text: "receipt" }] };
				},
			}),
		],
		hooks: [
			hook(ToolTask, {
				async beforeTool(call, api, context) {
					const decision = await api.readSignal(approval, call.id, context);
					gates.push(decision?.kind ?? "awaiting");
					if (!decision) return { sleep: { signals: [approval.key(call.id)] } };
					if (decision.kind !== "value" || !decision.value.allow) return { block: "denied" };
					return undefined;
				},
			}),
		],
	});
	const first = await open(
		[fauxAssistantMessage(fauxToolCall("effect", {}, { id: callId }), { stopReason: "toolUse" })],
		policy(),
		extension,
		directory,
	);
	await first.root.commit(async (tx) => {
		const state = await tx.doc(controls, first.root.id);
		state.paused = true;
		state.revision++;
	}, ctx);
	const queued = await first.root.submit({ type: "input", content: "A", requestId: "queued-A" }, ctx);
	const other = await first.harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } },
		ctx,
	);
	const { task, submission } = await park({
		harness: first.harness,
		root: other,
		gates,
		calls: () => first.faux.state.callCount,
	});
	expect(gates).toEqual(["awaiting"]);
	expect(first.faux.state.callCount).toBe(1);
	await first.harness.close(ctx);

	const { root, harness, faux } = await open(
		[fauxAssistantMessage("answer"), fauxAssistantMessage("answer")],
		policy(),
		extension,
		directory,
	);
	const b = await harness.conversation(other.id, ctx);
	if (!b) throw new Error("Missing second conversation");
	expect((await harness.getTask(task, ctx))?.state.status).toBe("sleeping");
	expect(await harness.commit((tx) => tx.signal(task, approval, callId, { allow: true }), ctx)).toBe("delivered");
	const ready = await harness.inspect(ctx);
	expect(ready.scheduling).toBe("paused");
	expect(ready.tasks.find((t) => t.record.id === task)?.state.kind).toBe("pending");
	expect(effects).toEqual([]);
	const release = (rollback: boolean) =>
		root.commit(async (tx) => {
			const state = await tx.doc(controls, root.id);
			state.paused = false;
			state.revision++;
			const placed = await root.releaseInbox(tx);
			expect(placed).toEqual([queued.id]);
			if (rollback) throw new Error("rollback A");
			return placed;
		}, ctx);
	// wait、waitForIdle 和 harness.signal 都会开启调度，恢复前只使用只读观察和 tx.signal。
	await expect(release(true)).rejects.toThrow("rollback A");
	expect(await harness.snapshot(controls, root.id, ctx)).toMatchObject({ paused: true, revision: 1 });
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toMatchObject([{ id: queued.id, content: "A" }]);
	const a = await harness.submission(queued.id, ctx);
	expect(await a?.status(ctx)).toMatchObject({ status: "queued", requestId: "queued-A" });
	const rolledBack = await harness.inspect(ctx);
	// 旧版错误启用调度时，等待确定的工具执行信号，不能凭异步回调还没来得及运行误判为没有效果。
	if (rolledBack.scheduling === "running") await executed.reached;
	expect({ scheduling: rolledBack.scheduling, effects }).toEqual({ scheduling: "paused", effects: [] });
	expect(await release(false)).toEqual([queued.id]);
	expect(await harness.snapshot(controls, root.id, ctx)).toMatchObject({ paused: false, revision: 2 });
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toEqual([]);
	expect(await a?.status(ctx)).toMatchObject({ id: queued.id, status: "placed" });
	expect((await harness.inspect(ctx)).scheduling).toBe("paused");
	expect(gates).toEqual(["awaiting"]);
	expect(effects).toEqual([]);
	expect(faux.state.callCount).toBe(0);

	harness.resume();
	await executed.reached;
	await harness.waitForIdle(ctx);
	expect(effects).toEqual([task]);
	expect(gates).toEqual(["awaiting", "value"]);
	expect(faux.state.callCount).toBe(2);
	const completed = await a?.status(ctx);
	expect(completed).toMatchObject({ id: queued.id, requestId: "queued-A", status: "done" });
	expect((await root.entries({}, 10, undefined, ctx)).items.filter(UserEntry.is)).toMatchObject([
		{ id: completed?.entry, model: [{ content: "A" }] },
	]);
	expect(await (await harness.submission(submission.id, ctx))?.status(ctx)).toMatchObject({
		id: submission.id,
		conversationId: b.id,
		status: "done",
	});
	expect((await b.entries({}, 10, undefined, ctx)).items.filter(ToolResultEntry.is)).toMatchObject([
		{ byTaskId: task, model: [{ toolCallId: callId, isError: false }] },
	]);
});
