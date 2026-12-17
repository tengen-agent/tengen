import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type Api,
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	Type,
} from "@tengen/ai";
import { RuntimeHost, RuntimeModel } from "@tengen/runtime-core";
import {
	PassthroughContextStrategy,
	type RuntimeSnapshot,
	type RuntimeToolDefinition,
} from "@tengen/runtime-core/kernel";
import { expect, it, onTestFinished } from "vitest";
import {
	createDurableSessionBackend,
	type DurableControl,
	type DurableHostBinding,
	readDurableHistory,
} from "../src/index.js";

const model: Model<Api> = {
	id: "model",
	name: "Fixed",
	provider: "fixture",
	api: "openai-responses",
	baseUrl: "https://test.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const sessionId = "product";
function answer(text: string, tool?: string, args: Record<string, unknown> = {}) {
	const result = createAssistantMessageEventStream();
	const msg = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
	msg.stopReason = tool ? "toolUse" : "stop";
	msg.content.push(tool ? { type: "toolCall", name: tool, id: text, arguments: args } : { type: "text", text });
	result.push({ type: "done", reason: msg.stopReason, message: msg });
	return result;
}
async function create(
	reply: (n: number) => ReturnType<typeof answer>,
	snapshot: (id: string) => Partial<RuntimeSnapshot> = () => ({}),
	extra: Partial<DurableHostBinding> = {},
	key?: string,
	initialModel = model,
) {
	const directory = await mkdtemp(join(import.meta.dirname, ".product-"));
	const calls: Context[] = [];
	const acquired: string[] = [];
	const released: string[] = [];
	let control!: DurableControl;
	const read: RuntimeToolDefinition = {
		name: "read",
		label: "Read",
		description: "Managed read",
		inputSchema: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "read once" }] };
		},
	};
	let family: { familyId: string; familyPath: string } | undefined;
	const host = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			forks: {
				allocate(source) {
					family = source;
					return { sessionId: "branch", path: join(directory, "branch") };
				},
				resolve(id, path) {
					return id === "branch" && path === join(directory, "branch") ? family : undefined;
				},
			},
			bind: async (request) => {
				const runtime = new RuntimeModel({
					initialModel,
					initialThinkingLevel: "off",
					catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
					credentials: { resolve: async () => "stub", refreshAuth: async () => undefined },
				});
				return {
					sessionId: request.sessionId!,
					cwd: directory,
					agentId: "product",
					revision: "r1",
					model: runtime,
					read,
					stream(_model, context) {
						calls.push(context);
						return reply(calls.length);
					},
					attachControl(port) {
						control = port;
					},
					product: {
						async acquire(context) {
							const id = context.operationId;
							acquired.push(id);
							return {
								modelBinding: await runtime.bind(context),
								compaction: { automatic: true, keepRecentTokens: 1 },
								authorizeOperation: async (tool) => tool.name === "render",
								takeContinuationKey: () => key,
								snapshot: {
									id,
									instructions: [],
									tools: new Map([["read", read]]),
									toolPolicy: { authorize: async () => true },
									contextProviders: [],
									contextStrategy: new PassthroughContextStrategy(),
									tokenBudget: 30000,
									reservedOutputTokens: 1000,
									observers: [],
									...snapshot(id),
								},
								async release() {
									released.push(id);
								},
							};
						},
					},
					async dispose() {},
					...extra,
				};
			},
		}),
	});
	onTestFinished(async () => {
		await host.close();
		await rm(directory, { recursive: true, force: true });
	});
	const session = await host.createConversation({ sessionId, cwd: directory, executionMode: "sandbox" });
	return { session, host, control, calls, acquired, released, directory };
}

it("宿主异步队列按修订取回附件、重排、移除和清空原 ID，重开不再消费", async () => {
	const { host, session, control, directory, calls } = await create(() => answer("ok"));
	await control.change(0, { kind: "pause" });
	const attachment = { kind: "file" as const, path: join(directory, "draft") };
	for (const text of ["a", "b", "c", "d"])
		await session.prompt({
			text,
			messageId: text,
			attachments: [attachment],
			streamingBehavior: text === "b" ? "steer" : "followUp",
		});
	const { ids, revision } = control.read();
	const compact = await host.queueSessionContextCompactionAsync(sessionId);
	expect(await host.queueSessionContextCompactionAsync(sessionId)).toEqual(compact);
	await expect(host.removeQueuedMessageAsync(sessionId, ids[0], revision)).rejects.toThrow();
	await host.reorderQueuedMessagesAsync(sessionId, [ids[3], ids[3], "unknown", ids[2]]);
	expect(control.read().ids).toEqual([ids[3], ids[1], ids[2], ids[0], compact.id]);
	expect(await host.recallQueuedMessageAsync(sessionId, ids[0])).toMatchObject({
		id: ids[0],
		text: "a",
		attachments: [attachment],
	});
	expect(await host.removeQueuedMessageAsync(sessionId, ids[0])).toBe(false);
	expect(await host.removeQueuedMessageAsync(sessionId, ids[2])).toBe(true);
	expect(await host.recallQueuedMessageAsync(sessionId, compact.id!)).toBeNull();
	expect(await host.clearQueueAsync(sessionId)).toEqual({ steering: ["b"], followUp: ["d", "context.compact"] });
	expect(host.getQueueState(sessionId)).toMatchObject({ paused: false, entries: [] });
	const sessionPath = session.sessionPath;
	await host.disposeSession(sessionId);
	const reopened = await host.createConversation({ sessionId, sessionPath, cwd: directory, executionMode: "sandbox" });
	expect(host.getQueueState(sessionId).entries).toEqual([]);
	await reopened.prompt({ text: "fresh" });
	expect(calls).toHaveLength(1);
});

it("无效的输入元数据不占用队列或消息 ID", async () => {
	const { session, control, host, calls } = await create(() => answer("ok"));
	await control.change(control.read().revision, { kind: "pause" });
	const invalid = JSON.parse(
		'{"messageId":"retry","text":"invalid","context":[{"type":"hint","modelVisible":true,"content":23}]}',
	);
	await expect(session.prompt(invalid)).rejects.toThrow(/metadata/);
	expect(control.read().ids).toEqual([]);
	await session.prompt({ messageId: "retry", text: "valid" });
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(1);
});

it("模型配置失败同样释放原产品租约", async () => {
	const run = await create(() => answer("unexpected"), undefined, undefined, undefined, { ...model, maxTokens: 0 });
	await expect(run.session.prompt({ text: "invalid" })).rejects.toThrow();
	expect(run.acquired).toHaveLength(1);
	expect(run.released).toEqual(run.acquired);
	expect(run.calls).toHaveLength(0);
});

it("暂停时独立继续失败轮，不提前交付后续消息", async () => {
	const run = await create((n) => (n === 1 ? createAssistantMessageEventStream() : answer(`reply ${n}`)));
	const { host, session, control, calls } = run;
	const first = session.prompt({ text: "interrupted" });
	await expect.poll(() => calls.length).toBe(1);
	await host.abort(sessionId);
	await first;
	await control.change(control.read().revision, { kind: "pause" });
	await session.prompt({ text: "later", streamingBehavior: "followUp" });
	const { ids } = control.read();
	expect(ids).toHaveLength(1);
	await host.continue(sessionId);
	expect(control.read().ids).toEqual(ids);
	expect(JSON.stringify(calls[1].messages)).not.toContain("later");
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(3);
	expect(JSON.stringify(calls[2].messages)).toContain("later");
});

const render: RuntimeToolDefinition = {
	name: "render",
	description: "Render",
	label: "Render",
	inputSchema: Type.Object({}),
	async execute() {
		throw new Error("Unexpected unmanaged call");
	},
};
it("未加载的同名占位工具不授权受管物理操作", async () => {
	let starts = 0;
	const run = await create(
		(n) => (n === 1 ? answer("operation", "render") : answer("done")),
		() => ({
			modelCallFrameComposer: {
				async compose({ frame }) {
					return { ...frame, unlistedTools: new Map([["render", render]]) };
				},
			},
		}),
		{
			operations: {
				subject: "user",
				tools: [{ name: "render", description: "Render", target: "v1", parameters: render.inputSchema }],
				async start({ operationId }) {
					starts++;
					return { operationId, status: "succeeded" };
				},
				async get() {
					throw new Error("Not issued");
				},
				async cancel() {
					throw new Error("Not issued");
				},
			},
		},
	);
	await run.session.prompt({ text: "test" });
	expect(starts).toBe(0);
	expect(JSON.stringify(run.calls[1].messages)).toContain("tool_not_loaded");
});

it("挂起后强停不等于物理取消，关闭重开必须先对账，不能借 continue 换键执行", async () => {
	let starts = 0;
	let cancels = 0;
	let port!: DurableControl;
	let parked!: () => void;
	const ready = new Promise<void>((resolve) => {
		parked = resolve;
	});
	let status = "running";
	const run = await create(
		() => answer("call", "render"),
		() => ({ tools: new Map([["render", render]]) }),
		{
			attachControl: (control) => {
				port = control;
			},
			operations: {
				subject: "user",
				tools: [{ name: "render", description: "Render", target: "v1", parameters: render.inputSchema }],
				async start({ operationId }) {
					starts++;
					return { operationId, status };
				},
				async get({ operationId }) {
					return { operationId, status };
				},
				async cancel({ operationId }) {
					cancels++;
					return { operationId, status };
				},
				wait: async (_key, signal) => {
					parked();
					await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				},
			},
		},
	);
	const { host, session, directory } = run;
	const prompt = session.prompt({ text: "only once" });
	await ready;
	await host.abort(sessionId);
	expect((await prompt)?.status).toBe("cancelled");
	const sessionPath = session.sessionPath;
	await host.disposeSession(sessionId);
	const reopened = await host.createConversation({ sessionId, cwd: directory, executionMode: "sandbox", sessionPath });
	await expect(host.continue(sessionId)).rejects.toThrow(/blocked/);
	const pending = await port.reconcile();
	expect(pending?.status).toBe("running");
	await expect(port.reconcile(pending)).rejects.toThrow(/Unverified/);
	status = "succeeded";
	const final = await port.reconcile();
	expect(final).toEqual({ ...pending, status });
	await expect(reopened.prompt({ text: "try again" })).rejects.toThrow(/operation_unconfirmed/);
	const history = reopened.readHistory();
	await port.reconcile(final);
	expect(reopened.readHistory()).toEqual(history);
	expect(await port.reconcile()).toBeUndefined();
	expect({ starts, cancels, models: run.calls.length }).toEqual({ starts: 1, cancels: 1, models: 1 });
});

it("并行工具逆序落盘后在检查点停止，Fork 必须保留整批工具结果", async () => {
	let resume!: () => void;
	const pending = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const read: RuntimeToolDefinition = {
		...render,
		name: "read",
		supportsParallelToolCalls: true,
		async execute({ toolCallId }) {
			if (toolCallId === "slow") await pending;
			return { content: [{ type: "text", text: toolCallId }] };
		},
	};
	const run = await create(
		() => {
			const stream = createAssistantMessageEventStream();
			const message = createAssistantMessage(
				{ api: model.api, provider: model.provider, model: model.id },
				{ stopReason: "toolUse" },
			);
			for (const id of ["slow", "fast"]) message.content.push({ type: "toolCall", name: "read", id, arguments: {} });
			stream.push({ type: "done", reason: "toolUse", message });
			return stream;
		},
		() => ({ tools: new Map([["read", read]]) }),
	);
	const { host, session, directory } = run;
	const order: string[] = [];
	session.subscribe((event) => {
		if (event.type === "tool.end") {
			order.push(event.toolCallId);
			if (event.toolCallId === "fast") {
				host.requestStopAtCheckpoint(sessionId, run.acquired[0]);
				resume();
			}
		}
	});
	expect(await session.prompt({ text: "batch" })).toMatchObject({ status: "cancelled" });
	expect(order).toEqual(["fast", "slow"]);
	const { path } = await host.forkSession(sessionId, session.readDocument().entries[0].id);
	await host.disposeSession(sessionId);
	const branch = await host.createConversation({
		sessionId: "branch",
		cwd: directory,
		executionMode: "sandbox",
		sessionPath: path,
	});
	expect(
		branch
			.readHistory()
			.flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message.toolCallId] : [])),
	).toEqual(["slow", "fast"]);
	expect(run.calls).toHaveLength(1);
});

it("RuntimeHost 按用户回合 Fork，共用排他写者，父支后续和子支续问互不串线", async () => {
	const { host, session, directory, calls } = await create((n) => answer(`reply ${n}`));
	await session.prompt({ text: "seed", messageId: "seed" });
	const rootPath = session.sessionPath!;
	const entry = session.readDocument().entries[0];
	await session.prompt({ text: "root only" });
	const fork = await host.forkSession(sessionId, entry.id);
	expect(fork.text).toBe("seed");
	const open = (id: string, path: string) =>
		host.createConversation({ sessionId: id, cwd: directory, executionMode: "sandbox", sessionPath: path });
	await expect(open("branch", fork.path)).rejects.toThrow(/writer/);
	await host.disposeSession(sessionId);
	const branch = await open("branch", fork.path);
	expect(branch.readHistory()).toHaveLength(2);
	await branch.prompt({ text: "branch only", messageId: "q" });
	expect(JSON.stringify(calls.at(-1))).not.toContain("root only");
	const history = branch.readHistory();
	await host.disposeSession("branch");
	const route = { resolve: () => ({ familyId: sessionId, familyPath: rootPath }) };
	await expect(readDurableHistory(directory, "branch", fork.path, route)).resolves.toEqual(history);
	await expect(readDurableHistory(directory, "other", fork.path, route)).rejects.toThrow(/fork/);
	await expect(readDurableHistory(directory, "branch", rootPath, route)).rejects.toThrow(/fork/);
	const original = await open(sessionId, rootPath);
	expect(JSON.stringify(original.readHistory())).not.toContain("branch only");
	await host.disposeSession(sessionId);
	const reopened = await open("branch", fork.path);
	expect(reopened.readHistory()).toEqual(history);
	await reopened.prompt({ text: "branch only", messageId: "q" });
	expect(calls).toHaveLength(3);
});

it("同轮多帧绑定一次，先物化提示再执行扩展，续跑和裁剪不污染用户历史", async () => {
	const order: string[] = [];
	let yields = 0;
	const run = await create(
		(n) => (n === 1 ? answer("one", "read") : answer(`reply ${n}`)),
		(id) => ({
			modelCallFrameComposer: {
				async compose({ frame, turnId }) {
					order.push(`frame:${turnId}`);
					return { ...frame, instructions: [{ id: "p", priority: 1, content: "bound" }] };
				},
			},
			agentRunPreparer: {
				async prepare({ resolveSystemPrompt }) {
					order.push(`prepare:${await resolveSystemPrompt()}`);
					return undefined;
				},
			},
			continuationPolicy: {
				async collect() {
					yields++;
					return yields === 1 ? [{ role: "user", content: `todo ${id}`, timestamp: 1 }] : [];
				},
			},
		}),
	);
	const input = {
		text: "first",
		messageId: "A",
		context: [{ type: "hint", modelVisible: true, display: false, content: "hidden" }],
	};
	const result = await run.session.prompt(input);
	expect(result).toMatchObject({ status: "completed" });
	expect(run.acquired).toEqual([result?.turnId]);
	expect(run.released).toEqual(run.acquired);
	expect(order).toEqual([
		`frame:${result?.turnId}`,
		"prepare:bound",
		`frame:${result?.turnId}`,
		`frame:${result?.turnId}`,
	]);
	expect(run.calls).toHaveLength(3);
	expect(run.calls.every((c) => JSON.stringify(c.messages).includes("hidden"))).toBe(true);
	expect(run.calls[2].messages.at(-1)).toMatchObject({ role: "user", content: `todo ${result?.turnId}` });
	const path = run.session.sessionPath!;
	await run.host.close();
	const history = await readDurableHistory(run.directory, sessionId, path);
	expect(JSON.stringify(history)).not.toContain("hidden");
	expect(history.filter((e) => e.type === "message")).toHaveLength(6);
});

it("按修订重排、撤回原附件并恢复；陈旧操作不改变队列", async () => {
	const { session, control, calls, host } = await create((n) => answer(`reply ${n}`));
	await control.change(control.read().revision, { kind: "pause" });
	const draft = {
		text: "draft",
		messageId: "recall",
		attachments: [{ kind: "file" as const, path: "/isolated/sample" }],
		images: [{ type: "image" as const, mimeType: "image/png", data: "AA==" }],
	};
	for (const input of [draft, { text: "A" }, { text: "B" }])
		expect(await session.prompt({ ...input, streamingBehavior: "followUp" })).toMatchObject({ status: "queued" });
	const { ids, revision } = control.read();
	expect(ids).toHaveLength(3);
	await control.change(revision, { kind: "order", ids: [ids[2], ids[0], ids[1]] });
	await expect(control.change(revision, { kind: "recall", id: ids[0] })).rejects.toThrow(/Stale/);
	expect(await control.change(control.read().revision, { kind: "recall", id: ids[0] })).toEqual(draft);
	expect(control.read().ids).toEqual([ids[2], ids[1]]);
	expect(calls).toHaveLength(0);
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(2);
	expect(calls.map((c) => c.messages.at(-1)?.content)).toEqual([
		[{ type: "text", text: "B" }],
		[{ type: "text", text: "A" }],
	]);
});

it.each([true, false])("上下文溢出只交给原生压缩一次，摘要成功=%s", async (success) => {
	let summaries = 0;
	const run = await create(
		(n) => {
			if (n !== 2) return answer("reply");
			const result = createAssistantMessageEventStream();
			const failure = { code: "AI_CONTEXT_OVERFLOW" as const, message: "private diagnostic", retryable: false };
			const message = createAssistantMessage(
				{ api: model.api, provider: model.provider, model: model.id },
				{ stopReason: "error", failure },
			);
			result.push({ type: "error", reason: "error", error: message, failure });
			return result;
		},
		() => ({
			contextSummaryStrategy: {
				async summarizeContext() {
					summaries++;
					if (!success) throw new Error("no summary");
					return { summary: "bounded", tokensBefore: 10 };
				},
			},
		}),
	);
	await run.session.prompt({ text: "seed" });
	const result = await run.session.prompt({ text: "oversized" });
	expect(summaries).toBe(1);
	expect(result?.status).toBe(success ? "completed" : "failed");
	expect(run.calls).toHaveLength(success ? 3 : 2);
	expect(run.session.readDocument().entries.filter((e) => e.type === "compaction")).toHaveLength(Number(success));
	expect(JSON.stringify(run.session.readHistory())).not.toContain("private diagnostic");
});

it("即使产品进程状态丢失，已提交续跑键也不会在重开后产生第二条输入", async () => {
	const run = await create(
		(n) => {
			if (n > 4) throw new Error("unbounded continuation");
			return answer("reply");
		},
		() => ({
			continuationPolicy: {
				async collect() {
					return [{ role: "user", content: "only once", timestamp: 3 }];
				},
			},
		}),
		{},
		"provider:job:1",
	);
	await run.session.prompt({ text: "first" });
	expect(run.calls).toHaveLength(2);
	const sessionPath = run.session.sessionPath;
	await run.host.disposeSession(sessionId);
	const next = await run.host.createConversation({
		sessionId,
		cwd: run.directory,
		executionMode: "sandbox",
		sessionPath,
	});
	await next.prompt({ text: "second" });
	expect(run.calls).toHaveLength(3);
	expect(JSON.stringify(next.readHistory()).match(/only once/g)).toHaveLength(1);
});

it("同一 Turn 跨帧重复调用 ID 不得再执行", async () => {
	const committed: string[] = [];
	const run = await create((n) => (n < 3 ? answer("reused", "read") : answer("unexpected")));
	run.session.subscribe((e) => {
		if (e.type === "tool.end") committed.push(e.toolCallId);
	});
	expect(await run.session.prompt({ text: "test" })).toMatchObject({ status: "failed" });
	expect(committed).toEqual(["reused"]);
	expect(run.calls).toHaveLength(2);
});

it.each([false, true])("纯文本收尾后按点击次序接力，只有压缩排队时停止也会冻结：%s", async (stop) => {
	const held = createAssistantMessageEventStream();
	let summaries = 0;
	const run = await create(
		(n) => (n === 2 ? held : answer(`reply ${n}`)),
		() => ({
			contextSummaryStrategy: {
				async summarizeContext() {
					summaries++;
					return { summary: "done", tokensBefore: 10 };
				},
			},
		}),
	);
	const { session, host, control, calls } = run;
	await session.prompt({ text: "seed" });
	const pending = session.prompt({ text: "working" });
	await expect.poll(() => calls.length).toBe(2);
	if (stop) {
		await control.change(control.read().revision, { kind: "compact" });
		expect(host.requestStopAtCheckpoint(sessionId, run.acquired[1])).toBe("requested");
	} else {
		for (const text of ["A", "B", "C"]) await session.prompt({ text, streamingBehavior: "followUp" });
		const ids = control.read().ids;
		for (const i of [2, 1]) expect(await host.sendQueuedMessageNow(sessionId, ids[i])).toBe("promoted");
	}
	for await (const event of answer("done")) held.push(event);
	const end = await pending;
	if (stop) {
		expect(end?.status).toBe("cancelled");
		expect(host.getQueueState(sessionId).paused).toBe(true);
		expect(summaries).toBe(0);
		await host.resumeQueue(sessionId);
		expect(summaries).toBe(1);
	} else {
		await expect.poll(() => calls.length).toBe(5);
		expect(calls.slice(2).map((c) => c.messages.at(-1)?.content)).toEqual(
			["C", "B", "A"].map((text) => [{ text, type: "text" }]),
		);
	}
});

it("手动摘要写回后完成 Hook 仍持有本次租约，不能交给抢先发送的新轮", async () => {
	let finish!: () => void;
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let entered = false;
	const run = await create(
		() => answer("reply"),
		() => ({
			manualCompactionStrategy: {
				async compactManual({ document }) {
					return {
						reason: "manual",
						summary: "summary",
						firstKeptEntryId: document.entries.at(-1)!.id,
						tokensBefore: 5,
						summaryMessage: { role: "user", content: "summary", timestamp: 1 },
					};
				},
				async onManualCompactionCommitted() {
					entered = true;
					await pending;
				},
			},
		}),
	);
	await run.session.prompt({ text: "seed" });
	await run.session.prompt({ text: "next" });
	const compact = run.host.compactSessionContext(sessionId);
	try {
		await expect.poll(() => entered).toBe(true);
		await expect(run.session.prompt({ text: "too early" })).rejects.toThrow();
		expect(run.released).toHaveLength(2);
	} finally {
		finish();
		await compact;
	}
	await run.session.prompt({ text: "new" });
	expect(run.calls).toHaveLength(3);
	expect(run.released).toEqual(run.acquired);
});

it("手动压缩按队列屏障执行，不会把后置消息送入摘要或提前交付", async () => {
	const summaries: string[] = [];
	const run = await create(
		(n) => answer(`reply ${n}`),
		() => ({
			contextSummaryStrategy: {
				async summarizeContext({ records }) {
					summaries.push(JSON.stringify(records));
					return { summary: "known summary", tokensBefore: 12 };
				},
			},
		}),
	);
	const { session, control, host, calls } = run;
	await session.prompt({ text: "seed" });
	await control.change(control.read().revision, { kind: "pause" });
	await session.prompt({ text: "before", streamingBehavior: "followUp" });
	await control.change(control.read().revision, { kind: "compact" });
	await session.prompt({ text: "after", streamingBehavior: "steer" });
	const ids = control.read().ids;
	expect(ids).toHaveLength(3);
	await expect(host.sendQueuedMessageNow(sessionId, ids[2])).rejects.toThrow(/barrier/);
	await host.resumeQueue(sessionId);
	await expect.poll(() => calls.length).toBe(3);
	expect(summaries).toHaveLength(1);
	expect(summaries[0]).toContain("seed");
	expect(summaries[0]).not.toContain("after");
	expect(JSON.stringify(calls.at(-1)?.messages)).toContain("known summary");
	expect(session.readDocument().entries.filter((e) => e.type === "compaction")).toHaveLength(1);
});

it("安全停止优先于自然续跑，强停必须命中原 Turn", async () => {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	const started = { resolve, promise };
	let yields = 0;
	const { host, session, control, acquired } = await create(
		() => {
			started.resolve();
			return createAssistantMessageEventStream();
		},
		() => ({
			continuationPolicy: {
				async collect() {
					yields++;
					return [];
				},
			},
		}),
	);
	const pending = session.prompt({ text: "wait" });
	await started.promise;
	expect(await control.forceStop(acquired[0])).toBe(false);
	expect(host.requestStopAtCheckpoint(sessionId, acquired[0])).toBe("requested");
	expect(await control.forceStop("old")).toBe(false);
	expect(await control.forceStop(acquired[0])).toBe(true);
	expect(await pending).toMatchObject({ status: "cancelled" });
	expect(yields).toBe(0);
});
