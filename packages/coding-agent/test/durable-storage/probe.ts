import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	hook,
	LiveDoc,
	ReadOnlySession,
	type SignalToken,
	type Storage,
	type Submission,
	type TaskId,
	ToolResultEntry,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bool, obj } from "@earendil-works/pi-schema";

export const approval: SignalToken<{ allow: boolean }> = defineSignal({
	name: "probe.approval",
	version: 1,
	schema: obj({ allow: bool() }),
});
export const callId = "effect-1";
const input = { type: "input", content: "record", requestId: "initial" } as const;

interface Probe {
	harness: Harness;
	root: Conversation;
	gates: string[];
	calls: () => number;
}

interface ProbeOptions {
	initial?: boolean;
	readOnly?: boolean;
	revoked?: boolean;
	effect: (task: TaskId) => void;
}

export async function openProbe(storage: Storage, options: ProbeOptions): Promise<Probe> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		...(options.initial
			? [fauxAssistantMessage(fauxToolCall("effect", {}, { id: callId }), { stopReason: "toolUse" })]
			: []),
		fauxAssistantMessage("checked"),
	]);
	const gates: string[] = [];
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "probe",
			tools: [
				defineTool({
					name: "effect",
					description: "Record one effect",
					parameters: obj({}),
					replay: "unsafe",
					execute: async (_, api) => {
						options.effect(api.taskId);
						return { output: [{ type: "text", text: "receipt" }] };
					},
				}),
			],
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api, ctx) => {
						const decision = await api.readSignal(approval, call.id, ctx);
						gates.push(decision?.kind ?? "awaiting");
						if (!decision) return { sleep: { signals: [approval.key(call.id)] } };
						// Pi 负责投递信号，是否仍有权执行只能由重绑后的宿主判断。
						if (options.revoked || decision.kind !== "value" || !decision.value.allow)
							return { block: "revoked" };
						return undefined;
					},
				}),
			],
		}),
	);
	const harness = await Harness.open(storage, { models, registry, readOnly: options.readOnly }, context);
	try {
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		return { harness, root, gates, calls: () => faux.state.callCount };
	} catch (error) {
		await harness.close(context);
		throw error;
	}
}

export async function park(probe: Probe): Promise<{ task: TaskId; submission: Submission }> {
	const { harness, root } = probe;
	const graph = await harness.watchTaskGraph(context);
	try {
		const sleeping = new Promise<TaskId>((resolve) => {
			graph.start(async (update) => {
				if (update.kind !== "value") return;
				for (const task of Object.values(update.value.tasks)) {
					if (task.state.status === "sleeping") resolve(task.id);
				}
			});
		});
		const submission = await root.submit(input, context);
		const task = await sleeping;
		const slot = (await harness.snapshot(LiveDoc, root.id, context))?.tools?.[0];
		assert.equal(slot?.status, "sleeping");
		assert.equal(slot.taskId, task);
		assert.equal(slot.callId, callId);
		return { task, submission };
	} finally {
		await graph.stop();
	}
}

async function settle(probe: Probe, submission: Submission, action: string) {
	const { harness, root } = probe;
	assert.equal((await harness.inspect(context)).scheduling, "paused");
	if (action === "wait") {
		assert.equal((await submission.wait(context)).status, "done");
		return;
	}
	// wait()/waitForIdle() 也会启动调度。仅观察任务图，确保所测入口独立完成恢复。
	const graph = await harness.watchTaskGraph(context);
	try {
		const drained = new Promise<void>((resolve) => {
			graph.start(async (update) => {
				if (update.kind === "value" && !Object.keys(update.value.tasks).length) resolve();
			});
		});
		if (action === "submit") {
			const again = await root.submit(input, context);
			assert.equal(again.id, submission.id);
		} else {
			assert.ok(action === "resume" || action === "revoked");
			harness.resume();
		}
		await drained;
		assert.equal((await submission.status(context)).status, "done");
	} finally {
		await graph.stop();
	}
}

async function runChild(action: string) {
	const readOnly = action === "view";
	const initial = action === "seed" || action === "crash";
	assert.match(relative(import.meta.dirname, process.cwd()), /^\.trial-\w+$/);
	// view 仅用已退出写者的离线副本验证 Harness 逻辑只读，不宣称 SQLite 连接物理只读。
	const storage = await openNodeSqliteStorage("session.db");
	const probe = await openProbe(storage, {
		initial,
		readOnly,
		revoked: action === "revoked",
		effect(task) {
			appendFileSync("effects", `${task}:receipt\n`, { flush: true });
			// 效果已完成，尚未返回 ToolExecutionResult；故意不执行任何清理或结算。
			if (action === "crash") process.exit(77);
		},
	});
	const { harness, root, gates, calls } = probe;
	try {
		const opened = await harness.inspect(context);
		assert.equal(opened.scheduling, "paused");
		assert.deepEqual(gates, []);
		assert.equal(calls(), 0);
		if (action === "writer") return { readOnly, scheduling: opened.scheduling };
		if (initial) {
			const { task, submission } = await park(probe);
			if (action === "crash") {
				await harness.signal(task, approval, callId, { allow: true }, context);
				await submission.wait(context);
				assert.fail("Tool did not terminate the process");
			}
			return { task, gates, calls: calls() };
		}
		const slot = (await harness.snapshot(LiveDoc, root.id, context))?.tools?.[0];
		const [pending] = opened.submissions;
		const taskState = slot?.taskId && (await harness.getTask(slot.taskId, context))?.state.status;
		if (readOnly) {
			assert.deepEqual(harness.wake(), { active: false });
			assert.throws(() => harness.resume(), ReadOnlySession);
			await assert.rejects(
				async () => root.submit({ type: "input", content: "forbidden" }, context),
				ReadOnlySession,
			);
			if (slot) {
				assert.ok(pending);
				const submission = await harness.submission(pending.id, context);
				assert.ok(submission);
				await assert.rejects(async () => submission.wait(context), ReadOnlySession);
			}
			assert.equal((await harness.inspect(context)).scheduling, "paused");
		} else {
			assert.ok(slot?.taskId);
			assert.ok(pending);
			const submission = await harness.submission(pending.id, context);
			assert.ok(submission);
			if (action === "grant") {
				// 模拟停机前已批准但尚未执行。tx.signal 不像 harness.signal 那样主动开启调度。
				const task = slot.taskId;
				const result = await harness.commit((tx) => tx.signal(task, approval, callId, { allow: true }), context);
				return { result, scheduling: (await harness.inspect(context)).scheduling, gates, calls: calls() };
			}
			await settle(probe, submission, action);
			assert.equal(await harness.signal(slot.taskId, approval, callId, { allow: true }, context), "closed");
		}
		const { items } = await root.entries({ order: "ascending" }, 20, undefined, context);
		const toolResults = items.filter(ToolResultEntry.is);
		for (const entry of toolResults) {
			if (!entry.data.diagnostics.some((item) => item.code === "interrupted")) continue;
			assert.ok(entry.byTaskId);
			const state = (await harness.getTask(entry.byTaskId, context))?.state;
			assert.equal(state?.status, "terminal");
			assert.equal(state.outcome.status, "failed");
			assert.deepEqual(state.outcome.result, { kind: "model", entryId: entry.id });
		}
		const results = toolResults.map((entry) => {
			const message = entry.model?.[0];
			assert.ok(message?.role === "toolResult");
			return {
				task: entry.byTaskId,
				callId: message.toolCallId,
				error: message.isError,
				codes: entry.data.diagnostics.map((item) => item.code),
			};
		});
		return { slot: slot?.status, taskState, task: slot?.taskId, gates, calls: calls(), results };
	} finally {
		await harness.close(context);
	}
}

if (import.meta.main) console.log(JSON.stringify(await runChild(process.argv[2])));
