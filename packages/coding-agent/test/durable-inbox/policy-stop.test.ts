import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, GenerationTask, hook, InboxDoc, UserEntry } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { controls, type Intent, open, policy } from "../durable-extension/policy.js";
import { gate } from "./memory-session.js";

it("未请求停止时先确认当前回答，afterRun 收尾前不放置新输入", async () => {
	const entered = gate();
	const release = gate();
	const completed: string[] = [];
	const extension = defineExtension({
		name: "observe-completion",
		hooks: [
			hook(GenerationTask, {
				async afterRun(run) {
					completed.push(run.reason);
					entered.release();
					await release.reached;
					return undefined;
				},
			}),
		],
	});
	const { root, faux } = await open([fauxAssistantMessage("one"), fauxAssistantMessage("two")], policy(), extension);
	const active = await root.submit({ type: "input", content: "start" }, ctx);
	try {
		await entered.reached;
		expect(await active.status(ctx)).toMatchObject({ status: "done" });
		const pending = await root.submit({ type: "input", content: "later" }, ctx);
		expect(await pending.status(ctx)).toMatchObject({ status: "queued" });
		expect(faux.state.callCount).toBe(1);
		release.release();
		expect(await pending.wait(ctx)).toMatchObject({ status: "done" });
	} finally {
		release.release();
	}
	await root.waitForIdle(ctx);
	expect(completed).toEqual(["answer", "answer"]);
	expect(faux.state.callCount).toBe(2);
});

it.each(["answer", "terminate"] as const)("%s：停止优先于自然结束的 afterRun 与下一条排队输入", async (kind) => {
	const entered = gate();
	const release = gate();
	let intent: Intent | undefined;
	const completed: string[] = [];
	const extension = defineExtension({
		name: "completion",
		tools: [
			defineTool({
				name: "complete",
				description: "Finish",
				parameters: obj({}),
				async execute() {
					return { control: { terminate: true }, output: [{ type: "text", text: "finished" }] };
				},
			}),
		],
		hooks: [
			hook(GenerationTask, {
				afterRun(run) {
					completed.push(run.reason);
					return undefined;
				},
			}),
		],
	});
	const { harness, root, faux } = await open(
		[
			async () => {
				entered.release();
				await release.reached;
				return kind === "answer"
					? fauxAssistantMessage("preserved")
					: fauxAssistantMessage(fauxToolCall("complete", {}, { id: "call" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("must not run"),
		],
		policy(() => intent),
		extension,
	);
	const active = await root.submit({ type: "input", content: "start" }, ctx);
	try {
		await entered.reached;
		const pending = await root.submit({ type: "input", content: "later", onAbort: "keep" }, ctx);
		intent = { runId: active.id, priority: pending.id, stop: true };
	} finally {
		release.release();
	}
	await root.waitForIdle(ctx);
	expect(await active.status(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
	expect(completed).toEqual([]);
	expect(faux.state.callCount).toBe(1);
	expect((await harness.snapshot(controls, root.id, ctx))?.paused).toBe(true);
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toMatchObject([
		{ id: intent.priority, content: "later" },
	]);
	const history = (await root.entries({ order: "ascending" }, 20, undefined, ctx)).items;
	expect(history.filter(UserEntry.is).map((entry) => entry.model?.[0]?.content)).toEqual(["start"]);
	expect(history.at(-1)?.model?.[0]?.content).toMatchObject([{ text: kind === "answer" ? "preserved" : "finished" }]);
});
