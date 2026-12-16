import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { awaitWithContext, BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	AssistantEntry,
	defineExtension,
	defineTool,
	GenerationTask,
	hook,
	InboxDoc,
	LiveDoc,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { expect, it, onTestFinished } from "vitest";
import { gate } from "../durable-inbox/memory-session.js";
import { controls, type Intent, open, policy } from "./policy.js";

it.each(["postTools", "request", "terminate", "limit"] as const)(
	"%s 安全停止优先于指定输入，整批工具结束后保留未消费项，关闭重开不重放意图",
	async (phase) => {
		const directory = await mkdtemp(join(import.meta.dirname, ".stop-"));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const started = gate();
		const slow = gate();
		const second = gate();
		const preparing = gate();
		const resume = gate();
		const signals: AbortSignal[] = [];
		const finished: string[] = [];
		let intent: Intent | undefined;
		let preparations = 0;
		const extension = defineExtension({
			name: "controlled-tools",
			tools: [
				defineTool({
					name: "probe",
					description: "Controlled read",
					parameters: obj({ key: str() }),
					executionMode: "parallel",
					async execute({ key }, _api, context) {
						if (!context.abortSignal) throw new Error("Missing tool signal");
						signals.push(context.abortSignal);
						if (signals.length === 2) started.release();
						await awaitWithContext(key === "first" ? slow.reached : second.reached, context);
						finished.push(key);
						return {
							output: [{ type: "text", text: key }],
							...(phase === "terminate" ? { control: { terminate: true } } : {}),
						};
					},
				}),
			],
			hooks: [
				hook(GenerationTask, {
					async beforeRequest(_request, _api, context) {
						preparations++;
						if (preparations === 2 && phase === "request") {
							preparing.release();
							await awaitWithContext(resume.reached, context);
						}
						return undefined;
					},
				}),
			],
		});
		const { root, harness, faux } = await open(
			[
				fauxAssistantMessage(
					[
						fauxToolCall("probe", { key: "first" }, { id: "first" }),
						fauxToolCall("probe", { key: "second" }, { id: "second" }),
					],
					{ stopReason: "toolUse" },
				),
			],
			policy(() => intent),
			extension,
			directory,
		);
		if (phase === "limit") await root.configure({ maxTurns: 1 }, ctx);
		const active = await root.submit({ type: "input", content: "start" }, ctx);
		await started.reached;
		const original = await root.submit({ type: "input", content: "earlier", whenBusy: "followUp" }, ctx);
		const priority = await root.submit({ type: "input", content: "later", whenBusy: "steer" }, ctx);
		intent = { runId: active.id, priority: priority.id, stop: phase !== "request" };
		try {
			const secondTask = (await harness.snapshot(LiveDoc, root.id, ctx))?.tools?.find(
				(tool) => tool.callId === "second",
			)?.taskId;
			if (!secondTask) throw new Error("Missing second task");
			second.release();
			expect((await harness.waitForTask(secondTask, ctx)).state.outcome.status).toBe("completed");
			expect(finished).toEqual(["second"]);
			expect(signals.some((signal) => signal.aborted)).toBe(false);
			expect((await active.status(ctx)).status).toBe("placed");
			slow.release();
			if (phase === "request") {
				await Promise.race([
					preparing.reached,
					active.wait(ctx).then(() => {
						throw new Error("Missed last request boundary");
					}),
				]);
				expect((await priority.status(ctx)).status).toBe("queued");
				intent.stop = true;
			}
		} finally {
			second.release();
			slow.release();
			resume.release();
		}
		expect(await active.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
		await root.waitForIdle(ctx);
		expect(finished).toEqual(["second", "first"]);
		expect(preparations).toBe(phase === "request" ? 2 : 1);
		expect(faux.state.callCount).toBe(1);
		const failure = (await harness.snapshot(LiveDoc, root.id, ctx))?.runFailure;
		if (!failure) throw new Error("Missing cancelled run");
		expect(failure).toMatchObject({ reason: "aborted", inputs: [active.id] });
		expect((await harness.getTask(failure.taskId, ctx))?.state).toMatchObject({
			status: "terminal",
			outcome: { status: "aborted" },
		});
		const entries = (await root.entries({ order: "ascending" }, 20, undefined, ctx)).items;
		expect(entries.filter(AssistantEntry.is)).toHaveLength(1);
		expect(entries.filter(ToolResultEntry.is).map((e) => e.model?.[0])).toMatchObject([
			{ toolCallId: "second", isError: false },
			{ toolCallId: "first", isError: false },
		]);
		expect(entries.filter(UserEntry.is).map((e) => e.model?.[0]?.content)).toEqual(["start"]);
		expect((await harness.snapshot(InboxDoc, root.id, ctx))?.items.map((item) => item.id)).toEqual([
			original.id,
			priority.id,
		]);
		expect((await original.status(ctx)).status).toBe("queued");
		expect((await priority.status(ctx)).status).toBe("queued");
		await harness.close(ctx);
		const again = await open(
			[fauxAssistantMessage("first resumed"), fauxAssistantMessage("second resumed")],
			policy(),
			extension,
			directory,
		);
		await again.root.waitForIdle(ctx);
		expect(await again.harness.snapshot(controls, again.root.id, ctx)).toEqual({
			paused: true,
			revision: 1,
			order: [],
		});
		expect(again.faux.state.callCount).toBe(0);
		expect(
			await again.root.commit(async (tx) => {
				const state = await tx.doc(controls, again.root.id);
				state.paused = false;
				state.revision++;
				return again.root.releaseInbox(tx);
			}, ctx),
		).toEqual([original.id]);
		await again.root.waitForIdle(ctx);
		const history = (await again.root.entries({ order: "ascending" }, 24, undefined, ctx)).items;
		expect(history.filter(UserEntry.is).map((e) => e.model?.[0]?.content)).toEqual(["start", "earlier", "later"]);
		expect(history.filter(ToolResultEntry.is)).toHaveLength(2);
		expect(again.faux.state.callCount).toBe(2);
		expect(finished).toEqual(["second", "first"]);
	},
);

it.each([false, true])(
	"文本回答时请求安全停止（afterRun=%s）：保留已生成的回答和 usage，但不把提交标为成功或消费排队项",
	async (afterRun) => {
		const first = gate();
		let followups = 0;
		const extension = defineExtension({
			name: "answer-cleanup",
			hooks: [
				hook(GenerationTask, {
					afterRun() {
						followups++;
						return undefined;
					},
				}),
			],
		});
		const reply = gate();
		let intent: Intent | undefined;
		const { root, harness, faux } = await open(
			[
				async () => {
					first.release();
					await reply.reached;
					return fauxAssistantMessage("visible final");
				},
			],
			policy(() => intent),
			afterRun ? extension : undefined,
		);
		const active = await root.submit({ type: "input", content: "start" }, ctx);
		await first.reached;
		const follow = await root.submit({ type: "input", content: "pending" }, ctx);
		intent = { runId: active.id, stop: true, priority: follow.id };
		reply.release();
		expect(await active.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect((await follow.status(ctx)).status).toBe("queued");
		expect(followups).toBe(0);
		const usage = (await harness.usage(ctx)).models["faux/faux-1"];
		expect(usage.output).toBeGreaterThan(0);
		expect((await root.entries({}, 10, undefined, ctx)).items.filter(AssistantEntry.is)).toMatchObject([
			{ model: [{ content: [{ text: "visible final" }], usage }] },
		]);
		expect((await harness.snapshot(controls, root.id, ctx))?.paused).toBe(true);
		expect(faux.state.callCount).toBe(1);
	},
);
