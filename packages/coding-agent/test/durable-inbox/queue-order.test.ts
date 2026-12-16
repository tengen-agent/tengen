import { awaitWithContext, BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	CompactionEntry,
	CompactionTask,
	defineExtension,
	defineTool,
	GenerationTask,
	hook,
	InboxDoc,
	UserEntry,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { gate, memorySession } from "./memory-session.js";

it("请求准备期间到达的 steer 不会使准备结果失效：先发送旧请求，再另发一次处理新输入", async () => {
	const preparing = gate();
	const resume = gate();
	const frames: unknown[][] = [];
	const extension = defineExtension({
		name: "late-steer",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(_request, _api, ctx) {
					if (frames.length === 0) {
						preparing.release();
						await awaitWithContext(resume.reached, ctx);
					}
					return undefined;
				},
			}),
		],
	});
	const { root, faux } = await memorySession(
		["first", "second"].map((text) => (request) => {
			frames.push(request.messages.filter((message) => message.role === "user").map((message) => message.content));
			return fauxAssistantMessage(text);
		}),
		extension,
	);
	const first = await root.submit({ type: "input", content: "start" }, context);
	await preparing.reached;
	const late = await root.submit({ type: "input", content: "late", whenBusy: "steer" }, context);
	expect((await late.status(context)).status).toBe("queued");
	expect(faux.state.callCount).toBe(0);
	resume.release();
	expect((await first.wait(context)).status).toBe("done");
	expect((await late.wait(context)).status).toBe("done");
	await root.waitForIdle(context);
	expect(faux.state.callCount).toBe(2);
	expect(frames).toEqual([["start"], ["start", "late"]]);
});

it("慢摘要不是压缩屏障：排队的 steer 越过 follow-up，撤回项不入历史，后续模型请求早于摘要落盘", async () => {
	const toolStarted = gate();
	const toolDone = gate();
	const summarizing = gate();
	const summaryDone = gate();
	const requestUsers: unknown[][] = [];
	const extension = defineExtension({
		name: "queue",
		tools: [
			defineTool({
				name: "hold",
				description: "Wait for the test to release the current tool round",
				parameters: obj({}),
				async execute(_args, _api, ctx) {
					toolStarted.release();
					await awaitWithContext(toolDone.reached, ctx);
					return { output: [{ type: "text", text: "done" }] };
				},
			}),
		],
		hooks: [
			hook(GenerationTask, {
				beforeRequest({ messages }) {
					requestUsers.push(
						messages.filter((message) => message.role === "user").map((message) => message.content),
					);
					return undefined;
				},
			}),
			hook(CompactionTask, {
				async beforeCompact(_range, _api, ctx) {
					summarizing.release();
					await awaitWithContext(summaryDone.reached, ctx);
					return { kind: "summary", summary: "seed summary" };
				},
			}),
		],
	});
	const { harness, root, faux } = await memorySession(
		[
			fauxAssistantMessage("seed answer"),
			fauxAssistantMessage(fauxToolCall("hold", {}, { id: "call" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("followed"),
		],
		extension,
	);
	const seed = await root.submit({ type: "input", content: "seed" }, context);
	expect((await seed.wait(context)).status).toBe("done");
	const active = await root.submit({ type: "input", content: "start" }, context);
	await toolStarted.reached;
	const taskId = await root.compact("summarize seed", context);
	const result = harness.waitForTask(taskId, context);
	await Promise.race([
		summarizing.reached,
		result.then(() => {
			throw new Error("Compaction skipped beforeCompact");
		}),
	]);
	const follow = await root.submit({ type: "input", content: "later", whenBusy: "followUp" }, context);
	const recall = await root.submit({ type: "input", content: "withdraw", whenBusy: "steer" }, context);
	const steer = await root.submit({ type: "input", content: "priority", whenBusy: "steer" }, context);
	expect(await recall.abort(context)).toBe("aborted");
	expect(await recall.wait(context)).toMatchObject({ status: "unanswered", reason: "aborted" });
	expect((await harness.snapshot(InboxDoc, root.id, context))?.items).toMatchObject([
		{ id: follow.id, mode: "followUp" },
		{ id: steer.id, mode: "steer" },
	]);
	toolDone.release();
	const original = await active.wait(context);
	const promoted = await steer.wait(context);
	const next = await follow.wait(context);
	expect(original.status).toBe("done");
	expect(promoted).toMatchObject({ status: "done", answer: original.answer });
	expect(next.status).toBe("done");
	expect(next.answer).not.toBe(original.answer);
	expect(requestUsers).toEqual([
		["seed"],
		["seed", "start"],
		["seed", "start", "priority"],
		["seed", "start", "priority", "later"],
	]);
	expect(await steer.abort(context)).toBe("settled");
	summaryDone.release();
	const { outcome } = (await result).state;
	if (outcome.status !== "completed" || !outcome.result.submissionId) throw new Error("Expected summary submission");
	const summary = await harness.submission(outcome.result.submissionId, context);
	expect((await summary?.wait(context))?.status).toBe("done");
	await root.waitForIdle(context);
	const history = (await root.entries({ order: "ascending" }, 30, undefined, context)).items;
	expect(history.filter(UserEntry.is).map((entry) => entry.model?.[0]?.content)).toEqual([
		"seed",
		"start",
		"priority",
		"later",
	]);
	expect(history.at(-1)?.kind).toBe(CompactionEntry.kind);
	expect((await harness.snapshot(InboxDoc, root.id, context))?.items).toEqual([]);
	expect(faux.state.callCount).toBe(4);
});
