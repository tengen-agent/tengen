import { awaitWithContext, type Context, BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	defineExtension,
	defineTool,
	type EntryId,
	GenerationTask,
	hook,
	InboxDoc,
	LiveDoc,
	type TaskId,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { gate, memorySession } from "./memory-session.js";

it("强停结束当前模型流，默认撤回待处理输入，只保留 onAbort: keep 的输入供取回", async () => {
	const started = gate();
	const { root, harness, faux } = await memorySession([
		async (_request, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("Missing model abort signal");
			started.release();
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			return fauxAssistantMessage("", { stopReason: "aborted" });
		},
	]);
	const active = await root.submit({ type: "input", content: "start" }, context);
	await started.reached;
	const withdraw = await root.submit({ type: "input", content: "ordinary" }, context);
	const keep = await root.submit({ type: "input", content: "keep", onAbort: "keep" }, context);
	await root.abort(context);
	expect(await active.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
	expect(await withdraw.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
	expect(await keep.status(context)).toMatchObject({ status: "queued" });
	expect((await harness.snapshot(InboxDoc, root.id, context))?.items).toMatchObject([
		{ id: keep.id, content: "keep" },
	]);
	expect(await keep.abort(context)).toBe("aborted");
	expect((await harness.snapshot(InboxDoc, root.id, context))?.items).toEqual([]);
	expect(faux.state.callCount).toBe(1);
});

const calls = () =>
	fauxAssistantMessage(
		[
			fauxToolCall("probe", { label: "first" }, { id: "call-1" }),
			fauxToolCall("probe", { label: "second" }, { id: "call-2" }),
		],
		{ stopReason: "toolUse" },
	);

it.each(["afterTools", "beforeRequest"] as const)(
	"%s 等待宿主按任务停止：比较队列消费点与模型调用边界",
	async (phase) => {
		const bothStarted = gate();
		const finishFirst = gate();
		const finishSecond = gate();
		const secondFinished = gate();
		const reached = gate<TaskId>();
		const preparing = gate();
		const prepared = gate();
		const finished: string[] = [];
		const toolSignals = new Map<string, AbortSignal>();
		let resultIds: readonly EntryId[] = [];
		let requests = 0;
		let stopRequested = false;
		// abortTask 要等本次 Hook 退出，不能在 Hook 内反向 await；宿主在 Hook 外发起并等待终态。
		async function checkpoint(taskId: TaskId, ctx: Context) {
			if (!stopRequested) return;
			const signal = ctx.abortSignal;
			if (!signal) throw new Error("Missing generation abort signal");
			reached.release(taskId);
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		}
		const extension = defineExtension({
			name: "checkpoint",
			tools: [
				defineTool({
					name: "probe",
					description: "Controlled parallel operation",
					parameters: obj({ label: str() }),
					executionMode: "parallel",
					async execute({ label }, _api, ctx) {
						if (!ctx.abortSignal) throw new Error("Missing tool abort signal");
						toolSignals.set(label, ctx.abortSignal);
						if (toolSignals.size === 2) bothStarted.release();
						await awaitWithContext(label === "first" ? finishFirst.reached : finishSecond.reached, ctx);
						finished.push(label);
						if (label === "second") secondFinished.release();
						return { output: [{ type: "text", text: label }] };
					},
				}),
			],
			hooks: [
				hook(GenerationTask, {
					async afterTools(_assistant, results, api, ctx) {
						resultIds = results;
						if (phase === "afterTools") await checkpoint(api.taskId, ctx);
						return undefined;
					},
					async beforeRequest(_request, api, ctx) {
						requests++;
						if (phase === "beforeRequest" && requests === 2) {
							preparing.release();
							await awaitWithContext(prepared.reached, ctx);
							await checkpoint(api.taskId, ctx);
						}
						return undefined;
					},
				}),
			],
		});
		const { harness, root, faux } = await memorySession(
			[calls(), fauxAssistantMessage("unexpected next answer")],
			extension,
		);
		const original = await root.submit({ type: "input", content: "start" }, context);
		await bothStarted.reached;
		const steer = await root.submit(
			{ type: "input", content: "priority", whenBusy: "steer", onAbort: "keep" },
			context,
		);
		const later = await root.submit(
			{ type: "input", content: "later", whenBusy: "followUp", onAbort: "keep" },
			context,
		);
		stopRequested = phase === "afterTools";
		finishSecond.release();
		await secondFinished.reached;
		expect(finished).toEqual(["second"]);
		expect(toolSignals.get("first")?.aborted).toBe(false);
		finishFirst.release();
		const missed = original.wait(context).then(() => {
			throw new Error("Missed stop checkpoint");
		});
		if (phase === "beforeRequest") {
			await Promise.race([preparing.reached, missed]);
			stopRequested = true;
			expect(await steer.abort(context)).toBe("already_placed");
			prepared.release();
		}
		const task = await Promise.race([reached.reached, missed]);
		expect(finished).toEqual(["second", "first"]);
		expect(await harness.abortTask(task, context)).toBe("marked");
		await root.waitForIdle(context);
		expect(await original.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect((await harness.snapshot(LiveDoc, root.id, context))?.runFailure).toMatchObject({
			taskId: task,
			reason: "aborted",
		});
		expect(requests).toBe(phase === "afterTools" ? 1 : 2);
		expect(faux.state.callCount).toBe(1);
		const history = (await root.entries({ order: "ascending" }, 20, undefined, context)).items;
		const results = history.filter(ToolResultEntry.is);
		expect(resultIds.map((id) => results.find((entry) => entry.id === id)?.model?.[0])).toMatchObject([
			{ role: "toolResult", toolCallId: "call-1", isError: false },
			{ role: "toolResult", toolCallId: "call-2", isError: false },
		]);
		expect(results).toHaveLength(2);
		const queued = (await harness.snapshot(InboxDoc, root.id, context))?.items;
		expect(await later.status(context)).toMatchObject({ status: "queued" });
		if (phase === "afterTools") {
			expect(queued?.map(({ id }) => id)).toEqual([steer.id, later.id]);
			expect(await steer.status(context)).toMatchObject({ status: "queued" });
		} else {
			// 最后一次请求准备时再停止虽未调模型，但 steer 已被写入历史，不再可撤回。
			expect(queued?.map(({ id }) => id)).toEqual([later.id]);
			expect(await steer.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
			expect(history.at(-1)?.model?.[0]).toMatchObject({ role: "user", content: "priority" });
		}
	},
);
