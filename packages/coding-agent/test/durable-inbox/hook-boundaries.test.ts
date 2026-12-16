import { awaitWithContext, BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineExtension,
	defineTool,
	type Extension,
	Harness,
	hook,
	InboxDoc,
	MemoryStorage,
	type QueueMode,
	ToolResultEntry,
	ToolTask,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { expect, it, onTestFinished } from "vitest";
import { gate } from "./memory-session.js";

async function setup(extension: Extension, followUpMode: QueueMode = "one-at-a-time") {
	const fake = fauxProvider();
	const models = createModels();
	models.setProvider(fake.provider);
	const frames: unknown[] = [];
	fake.setResponses([
		fauxAssistantMessage(fauxToolCall("controlled", {}, { id: "call" }), { stopReason: "toolUse" }),
		(request) => {
			frames.push(request.messages);
			return fauxAssistantMessage("answer");
		},
		fauxAssistantMessage("another answer"),
	]);
	const registry = createRegistry();
	registry.install(extension);
	const reports: string[] = [];
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry,
			settings: { followUpMode, retry: { enabled: false } },
			onReport: (report) => reports.push(String(report.error)),
		},
		ctx,
	);
	onTestFinished(() => harness.close(ctx));
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const active = await root.submit({ type: "input", content: "start" }, ctx);
	return { root, harness, active, fake, frames, reports };
}

it.each(["all", "one-at-a-time"] as const)("自然终止没有暂停语义：%s 仍消费全部保留输入", async (mode) => {
	const started = gate();
	const release = gate();
	const extension = defineExtension({
		name: "finish",
		tools: [
			defineTool({
				name: "controlled",
				description: "Finish current round",
				parameters: obj({}),
				async execute(_args, _api, context) {
					started.release();
					await awaitWithContext(release.reached, context);
					return { control: { terminate: true }, output: [{ type: "text", text: "finished" }] };
				},
			}),
		],
	});
	const { root, harness, active, fake, reports } = await setup(extension, mode);
	await started.reached;
	const first = await root.submit({ type: "input", content: "first", onAbort: "keep" }, ctx);
	const second = await root.submit({ type: "input", content: "second", onAbort: "keep" }, ctx);
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items.map(({ id }) => id)).toEqual([first.id, second.id]);
	release.release();
	await root.waitForIdle(ctx);
	for (const item of [active, first, second]) expect(await item.status(ctx)).toMatchObject({ status: "done" });
	expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items).toEqual([]);
	expect(fake.state.callCount).toBe(mode === "all" ? 2 : 3);
	expect(reports).toEqual([]);
});

it.each([false, true])("审批异常必须在 Hook 内转成安全拒绝；使用保护边界=%s", async (guarded) => {
	const marker = "synthetic-approval-private-marker";
	let effects = 0;
	function check(): never {
		throw new Error(marker);
	}
	const extension = defineExtension({
		name: "guard",
		tools: [
			defineTool({
				name: "controlled",
				description: "Protected effect",
				parameters: obj({}),
				async execute() {
					effects++;
					return { output: [] };
				},
			}),
		],
		hooks: [
			hook(ToolTask, {
				beforeTool() {
					if (!guarded) return check();
					try {
						return check();
					} catch {
						return { block: "APPROVAL_UNAVAILABLE" };
					}
				},
			}),
		],
	});
	const { root, harness, active, fake, frames, reports } = await setup(extension);
	expect(await active.wait(ctx)).toMatchObject({ status: "done" });
	await root.waitForIdle(ctx);
	const entries = (await root.entries({}, 10, undefined, ctx)).items;
	const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 10), ctx);
	expect(effects).toBe(0);
	expect(fake.state.callCount).toBe(2);
	expect(entries.filter(ToolResultEntry.is).map((e) => e.model?.[0])).toMatchObject([
		{ isError: true, toolCallId: "call" },
	]);
	expect(JSON.stringify(frames).includes(marker)).toBe(!guarded);
	expect(JSON.stringify(entries).includes(marker)).toBe(!guarded);
	if (guarded) {
		expect(JSON.stringify(frames)).toContain("APPROVAL_UNAVAILABLE");
		expect(JSON.stringify(tasks)).not.toContain(marker);
		expect(reports).toEqual([]);
	}
});
