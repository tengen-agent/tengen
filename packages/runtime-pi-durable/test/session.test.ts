import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
	type Api,
	type AssistantMessage,
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
	Type,
} from "@tengen/ai";
import { RuntimeHost, RuntimeModel, type SessionEvent } from "@tengen/runtime-core";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDurableSessionBackend, readDurableHistory } from "../src/index.js";

const sessionId = "isolated";
const model: Model<Api> = {
	provider: "local",
	id: "first",
	api: "openai-completions",
	name: "Offline",
	baseUrl: "https://model.invalid/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 2048,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const catalog = [model, { ...model, id: "second", contextWindow: 64000 }];
const key = "synthetic-credential-not-for-disk";
function response(text: string, failure?: AssistantMessage["failure"]) {
	const stream = createAssistantMessageEventStream();
	const msg = createAssistantMessage(
		{ model: model.id, api: model.api, provider: model.provider },
		{ stopReason: failure ? "error" : "stop" },
	);
	if (text) msg.content.push({ type: "text", text });
	if (failure)
		stream.push({
			type: "error",
			reason: "error",
			failure,
			error: { ...msg, errorMessage: failure.message, failure },
		});
	else stream.push({ type: "done", reason: "stop", message: msg });
	return stream;
}
function calls(...ids: string[]) {
	const stream = createAssistantMessageEventStream();
	const msg = createAssistantMessage(
		{ model: model.id, api: model.api, provider: model.provider },
		{ stopReason: "toolUse" },
	);
	for (const id of ids) msg.content.push({ type: "toolCall", name: "read", id, arguments: { path: id } });
	stream.push({ type: "done", reason: "toolUse", message: msg });
	return stream;
}
function gate() {
	let open!: () => void;
	const ready = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { ready, open };
}
async function fixture(
	source: (n: number, options: SimpleStreamOptions, context: Context) => ReturnType<typeof response>,
	execute?: RuntimeToolDefinition["execute"],
	resolve: (value: Model<Api>) => Promise<string> = async () => key,
) {
	const directory = await mkdtemp(join(import.meta.dirname, ".fixture-"));
	const requests: { model: string; context: Context; reasoning?: string }[] = [];
	const events: SessionEvent[] = [];
	let released = 0;
	async function open(sessionPath?: string, revision = "fixed", failDispose = false) {
		const runtime = new RuntimeModel({
			initialModel: model,
			initialThinkingLevel: "off",
			catalog: {
				refresh() {},
				listAvailable: () => catalog,
				find: (provider, id) => catalog.find((m) => m.provider === provider && m.id === id),
			},
			credentials: { resolve, refreshAuth: async () => undefined },
		});
		const backend = createDurableSessionBackend({
			directory,
			bind: async () => ({
				sessionId,
				agentId: "fixture",
				cwd: directory,
				revision,
				model: runtime,
				read: {
					name: "read",
					description: "Read",
					label: "Read",
					inputSchema: Type.Object({ path: Type.String() }),
					supportsParallelToolCalls: true,
					execute:
						execute ??
						(async () => {
							throw new Error("Unexpected read");
						}),
				},
				stream(m, context, options: SimpleStreamOptions = {}) {
					requests.push({ model: m.id, context, reasoning: options.reasoning });
					return source(requests.length, options, context);
				},
				async dispose() {
					released++;
					if (failDispose) throw new Error("release failed");
				},
			}),
		});
		const host = new RuntimeHost({ sessionBackend: backend });
		onTestFinished(() => host.close());
		const session = await host.createConversation({
			sessionId,
			cwd: directory,
			executionMode: "sandbox",
			sessionPath,
		});
		session.subscribe((e) => events.push(e));
		if (!session.sessionPath) throw new Error("Missing path");
		return { session, host, path: session.sessionPath, runtime };
	}
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return { ...(await open()), open, directory, requests, events, releases: () => released };
}

it("普通请求在途重连只等待原提交，其他 ID 仍拒绝忙时准入", async () => {
	const ready = gate();
	const output = createAssistantMessageEventStream();
	const run = await fixture(() => {
		ready.open();
		return output;
	});
	const input = { text: "input", messageId: "original" };
	const first = run.session.prompt(input);
	await ready.ready;
	const again = run.session.prompt(input).catch(() => "rejected");
	try {
		await expect(run.session.prompt({ ...input, messageId: "new" })).rejects.toMatchObject({ code: "SESSION_BUSY" });
		await expect(run.session.prompt({ ...input, text: "changed" })).rejects.toThrow(/conflict/);
	} finally {
		const message = createAssistantMessage({ api: model.api, model: model.id, provider: model.provider });
		message.content.push({ type: "text", text: "answer" });
		output.push({ type: "done", reason: "stop", message });
		await first;
	}
	expect(await again).toEqual(await first);
	expect(run.requests).toHaveLength(1);
});

it("同键并发和断连重提只认原请求，摘要按字段规范化，异文与配置冲突拒绝", async () => {
	const run = await fixture(() => response("answer"));
	const input = {
		text: "question",
		messageId: "one",
		metadata: { x: 1, y: 2 },
		streamingBehavior: "followUp" as const,
	};
	const [a, b] = await Promise.all([
		run.session.prompt(input),
		run.session.prompt({ ...input, metadata: { y: 2, x: 1 } }),
	]);
	expect(a).toMatchObject({ status: "completed", turnId: expect.any(String) });
	expect(b).toEqual(a);
	for (const change of [
		{ text: "changed" },
		{ metadata: { x: 2 } },
		{ modelKey: "local/second" },
		{ attachments: [{ kind: "file" as const, path: "sample" }] },
		{ context: [{ type: "note", content: "other", modelVisible: true }] },
	])
		await expect(run.session.prompt({ ...input, ...change })).rejects.toThrow(/conflict/);
	await run.host.close();
	await expect(run.open(run.path, "different", true)).rejects.toThrow(/rollback failed/);
	await expect(run.open(run.path, "different")).rejects.toThrow(/binding mismatch/);
	const reopened = await run.open(run.path);
	expect(await reopened.session.prompt(input)).toEqual(a);
	expect(run.requests).toHaveLength(1);
	expect(run.releases()).toBe(3);
	expect(run.events.filter((e) => e.type === "conversation.turn.completed")).toHaveLength(1);
});

it.each(["failure", "checkpoint", "abort"])("%s 后保留排队项，重开先冻结，明确恢复只放置原 ID 一次", async (mode) => {
	const started = gate();
	const pending = createAssistantMessageEventStream();
	const run = await fixture((n) => {
		if (n !== 1) return response("next");
		started.open();
		return pending;
	});
	const input = { text: "first", messageId: "a" };
	const running = run.session.prompt(input);
	await started.ready;
	const active = run.host.getActiveTurnId(sessionId)!;
	const queued = await run.host.queuePromptIfRunning(sessionId, {
		text: "later",
		messageId: "b",
		streamingBehavior: "followUp",
	});
	if (queued.status !== "queued" || !queued.id) throw new Error("Missing queue receipt");
	if (mode !== "abort") {
		expect(await run.host.sendQueuedMessageNow(sessionId, queued.id)).toBe("promoted");
		expect(run.host.requestStopAtCheckpoint(sessionId, active)).toBe("requested");
		const message = createAssistantMessage(
			{ provider: "local", model: model.id, api: model.api },
			{ stopReason: mode === "failure" ? "error" : "stop" },
		);
		message.content.push({ type: "text", text: "partial" });
		if (mode === "failure")
			pending.push({
				type: "error",
				reason: "error",
				error: message,
				failure: { code: "AI_PERMISSION_DENIED", retryable: false, message: key },
			});
		else pending.push({ type: "done", reason: "stop", message });
	} else await run.host.abort(sessionId);
	const outcome = await running;
	expect(outcome.status).toBe(mode === "failure" ? "failed" : "cancelled");
	if (mode === "failure") {
		expect(outcome.error?.code).toBe("AI_PERMISSION_DENIED");
		expect(run.session.readMessages().at(-1)).toMatchObject({ content: [{ text: "partial" }] });
	}
	expect(run.host.getQueueState(sessionId)).toMatchObject({
		paused: true,
		entries: [{ id: queued.id, displayText: "later" }],
	});
	await run.host.close();
	const { session, host } = await run.open(run.path);
	expect(host.getQueueState(sessionId)).toMatchObject({
		paused: true,
		stopRequestedTurnId: undefined,
		entries: [{ id: queued.id, pendingAtCheckpoint: undefined }],
	});
	expect(await session.prompt(input)).toEqual(outcome);
	await expect(host.continue(sessionId)).rejects.toThrow(/blocked/);
	expect(run.requests).toHaveLength(1);
	const answered = gate();
	session.subscribe((e) => {
		if (e.type === "conversation.turn.completed") answered.open();
	});
	await host.resumeQueue(sessionId);
	await answered.ready;
	expect(session.readHistory().filter((e) => e.type === "message" && e.message.role === "user")).toMatchObject([
		{ messageId: "a" },
		{ messageId: "b", turnId: `pi:turn:${queued.id}` },
	]);
	expect(run.requests).toHaveLength(2);
	expect(JSON.stringify(run.events)).not.toContain(key);
	await host.close();
	expect((await readFile(run.path)).includes(key)).toBe(false);
});

it("自动接力期间取消凭证等待，冻结原输入，宿主仍能明确恢复", async () => {
	const waiting = gate(),
		done = gate(),
		first = gate(),
		blocked = gate();
	let credentials = 0;
	const output = createAssistantMessageEventStream();
	const run = await fixture(
		(n) => {
			if (n === 1) {
				first.open();
				return output;
			}
			return response("ok");
		},
		undefined,
		async () => {
			if (++credentials === 2) {
				waiting.open();
				await blocked.ready;
			}
			return key;
		},
	);
	const running = run.session.prompt("A");
	await first.ready;
	const queued = await run.host.queuePromptIfRunning(sessionId, { text: "B", messageId: "second" });
	if (queued.status !== "queued") throw new Error("Missing queue");
	const message = createAssistantMessage({ api: model.api, model: model.id, provider: model.provider });
	message.content.push({ type: "text", text: "answer" });
	output.push({ type: "done", reason: "stop", message });
	await running;
	await waiting.ready;
	await run.host.abort(sessionId);
	blocked.open();
	expect(run.host.getQueueState(sessionId)).toMatchObject({ paused: true, entries: [{ id: queued.id }] });
	run.session.subscribe((e) => {
		if (e.type === "conversation.turn.completed") done.open();
	});
	await run.host.resumeQueue(sessionId);
	await done.ready;
	expect(run.requests).toHaveLength(2);
});

it("在途正常关闭先取消已知工作，重开不重发且保留原回执", async () => {
	const ready = gate();
	const run = await fixture(() => {
		ready.open();
		return createAssistantMessageEventStream();
	});
	const input = { text: "close", messageId: "close" };
	const result = run.session.prompt(input).then(
		(value) => value,
		() => "rejected",
	);
	await ready.ready;
	expect(run.host.getRunningSessionPaths()).toContain(run.path);
	const late: SessionEvent[] = [];
	const off = run.session.subscribe((e) => late.push(e));
	expect(late.some((e) => e.type === "model.request.started")).toBe(true);
	off();
	await run.host.close();
	const restored = await run.open(run.path);
	const receipt = await restored.session.prompt(input);
	expect(receipt.status).toBe("cancelled");
	expect(await result).toEqual(receipt);
	expect(run.requests).toHaveLength(1);
});

it("工具逆序结束只按调用顺序投影，换模只作用于下一 Turn", async () => {
	const first = gate(),
		second = gate();
	const run = await fixture(
		(n) => (n === 1 ? calls("slow", "fast") : response("answer")),
		async ({ toolCallId }) => {
			if (toolCallId === "slow") await first.ready;
			return { content: [{ type: "text", text: toolCallId }] };
		},
	);
	run.session.subscribe((e) => {
		if (e.type === "tool.end" && e.toolCallId === "fast") second.open();
	});
	const running = run.session.prompt({ text: "start", reasoning: "high" });
	await second.ready;
	await run.host.updateSettings(sessionId, { modelKey: "local/second" });
	first.open();
	expect((await running).status).toBe("completed");
	await run.session.prompt("follow up");
	expect(run.requests.map((x) => x.model)).toEqual(["first", "first", "second"]);
	expect(run.events.filter((e) => e.type === "usage.update").map((e) => e.contextWindow)).toEqual([
		32000, 32000, 64000,
	]);
	expect(run.requests.slice(0, 2).map((x) => x.reasoning)).toEqual(["high", "high"]);
	expect(run.events.filter((e) => e.type === "tool.end").map((e) => e.toolCallId)).toEqual(["fast", "slow"]);
	for (const messages of [run.requests[1].context.messages, run.session.readMessages()])
		expect(messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId)).toEqual(["slow", "fast"]);
	const history = run.session.readHistory();
	await run.host.close();
	expect(await readDurableHistory(run.directory, sessionId, run.path)).toEqual(history);
});

it("并发等待各自准入，已准入的 signal 只取消自己的回合", async () => {
	const ready = gate();
	const run = await fixture((n) => {
		if (n === 1) {
			ready.open();
			return createAssistantMessageEventStream();
		}
		return response("ok");
	});
	const controller = new AbortController();
	const first = run.host.promptWhenAvailable(sessionId, { text: "A" }, controller.signal);
	await ready.ready;
	const rest = Promise.allSettled(
		["B", "C"].map((text) => run.host.promptWhenAvailable(sessionId, { text, modelKey: "local/second" })),
	);
	controller.abort();
	expect(await first).toMatchObject({ status: "cancelled" });
	expect(await rest).toMatchObject([{ value: { status: "completed" } }, { value: { status: "completed" } }]);
	expect(run.requests).toHaveLength(3);
});

it("绑定期间取消不写输入，也不改变下一次的默认模型", async () => {
	const ready = gate(),
		finish = gate();
	const run = await fixture(
		() => response("answer"),
		undefined,
		async (m) => {
			if (m.id === "second") {
				ready.open();
				await finish.ready;
			}
			return key;
		},
	);
	const cancel = new AbortController();
	const result = run.host.promptWhenAvailable(sessionId, { text: "B", modelKey: "local/second" }, cancel.signal);
	await ready.ready;
	cancel.abort();
	// 凭证端尚未返回也必须能撤销，不占住 Pi 事务。
	await expect(result).rejects.toThrow();
	finish.open();
	expect(run.session.readHistory()).toHaveLength(0);
	await run.session.prompt("A");
	expect(run.requests.map((r) => r.model)).toEqual(["first"]);
});

it("临时推理设置不吞掉并发显式切模", async () => {
	const waiting = gate(),
		proceed = gate();
	const run = await fixture(
		() => response("answer"),
		undefined,
		async (value) => {
			if (value.id === "second") {
				waiting.open();
				await proceed.ready;
			}
			return key;
		},
	);
	const update = run.host.updateSettings(sessionId, { modelKey: "local/second" });
	await waiting.ready;
	try {
		await run.session.prompt({ text: "A", reasoning: "high" });
	} finally {
		proceed.open();
	}
	await update;
	await run.session.prompt("B");
	expect(run.requests.map((r) => r.model)).toEqual(["first", "second"]);
});

it.each(["abort", "close"])("压缩准备中 %s 不等待迟到凭证，也不将压缩伪装为流式回合", async (mode) => {
	const waiting = gate(),
		blocked = gate();
	const run = await fixture(
		() => response("unexpected"),
		undefined,
		async () => {
			waiting.open();
			await blocked.ready;
			return key;
		},
	);
	const pending = run.session.compact().then(
		() => "success",
		() => "cancelled",
	);
	expect(run.session.readState().isStreaming).toBe(false);
	expect(run.session.readCompactionState().isCompacting).toBe(true);
	try {
		if (mode === "abort") {
			await waiting.ready;
			run.session.abortCompaction();
		} else await run.host.close();
		expect(await pending).toBe("cancelled");
	} finally {
		blocked.open();
	}
	await run.host.close();
	const restored = await run.open(run.path);
	expect(restored.session.readCompactionState().isCompacting).toBe(false);
	expect(run.requests).toHaveLength(0);
});

it("超出 watch 窗口的消息完整分页；手动摘要、改名和重开不多发模型请求", async () => {
	let summary: SimpleStreamOptions | undefined;
	const run = await fixture((_, options) => {
		summary = options;
		return response("reply");
	});
	for (let i = 0; i < 35; i++) expect((await run.session.prompt(`q${i}`)).status).toBe("completed");
	await run.host.renameSessionById(sessionId, "sample");
	const result = await run.session.compact("retain-test");
	expect(result.summary).toContain("reply");
	expect(summary).toMatchObject({ cacheRetention: "none", maxTokens: expect.any(Number) });
	expect(JSON.stringify(run.requests.at(-1)?.context.messages)).toContain("retain-test");
	const history = run.session.readHistory();
	expect(history.filter((e) => e.type === "message")).toHaveLength(70);
	expect(history.at(-1)).toMatchObject({ type: "compaction" });
	await run.host.close();
	const restored = await run.open(run.path);
	expect(restored.session.readHistory()).toEqual(history);
	expect(restored.session.readDocument().name).toBe("sample");
	expect(run.requests).toHaveLength(36);
});

it("仅 Durable 重试无输出的限流；同步异常不重发、诊断不泄露", async () => {
	const run = await fixture((n, options) => {
		if (options.maxRetries !== 0 || options.apiKey !== key) throw new Error("Unbound call");
		if (n === 1) return response("", { code: "AI_RATE_LIMITED", retryable: true, message: key });
		if (n === 2) return response("ok");
		throw new Error(key);
	});
	expect((await run.session.prompt("once")).status).toBe("completed");
	expect(await run.session.prompt("twice")).toMatchObject({
		status: "failed",
		error: { code: "AI_STREAM_PROTOCOL_FAILED" },
	});
	expect(run.requests).toHaveLength(3);
	expect(run.events.filter((e) => e.type === "conversation.turn.started")).toHaveLength(2);
	expect(run.events.filter((e) => e.type === "conversation.turn.failed")).toHaveLength(1);
	expect(JSON.stringify(run.events)).not.toContain(key);
});

it("同一 Run 只在工具结束后的发送准入点放置指定输入，重开保留双方关联", async () => {
	const entered = gate(),
		finish = gate();
	const run = await fixture(
		(n) => (n === 1 ? calls("active") : response("done")),
		async () => {
			entered.open();
			await finish.ready;
			return { content: [{ type: "text", text: "tool" }] };
		},
	);
	const prompt = run.session.prompt({ text: "a", messageId: "a" });
	await entered.ready;
	const input = { text: "b", messageId: "b", streamingBehavior: "followUp" as const };
	const queued = await run.host.queuePromptIfRunning(sessionId, input);
	if (queued.status !== "queued" || !queued.id) throw new Error("Missing queued input");
	expect(await run.host.sendQueuedMessageNow(sessionId, queued.id)).toBe("promoted");
	finish.open();
	const receipt = await prompt;
	expect(run.requests[1].context.messages.at(-1)).toMatchObject({ role: "user", content: [{ text: "b" }] });
	const before = run.session.readHistory();
	await run.host.close();
	const reopened = await run.open(run.path);
	expect(reopened.session.readHistory()).toEqual(before);
	expect(await reopened.session.prompt(input)).toEqual(receipt);
	expect(run.requests).toHaveLength(2);
});

it("工具已返回但结果 Entry 被拒写时不得发布 tool.end 或发起下次推理", async () => {
	const effects: string[] = [];
	const run = await fixture(
		(n) => (n === 1 ? calls("call") : response("unexpected")),
		async ({ toolCallId }) => {
			effects.push(toolCallId);
			return { content: [{ type: "text", text: "ok" }] };
		},
	);
	const commit = SqliteStorage.prototype.commit;
	const spy = vi.spyOn(SqliteStorage.prototype, "commit").mockImplementation(async function (
		this: SqliteStorage,
		batches,
		receive,
		context,
	) {
		if (
			batches.some((batch) => batch.some((write) => write.type === "entry" && write.value.kind === "pi.tool-result"))
		)
			throw new Error("injected storage error");
		return commit.call(this, batches, receive, context);
	});
	try {
		await expect(run.session.prompt("read")).rejects.toThrow(/storage/i);
	} finally {
		spy.mockRestore();
	}
	expect(effects).toEqual(["call"]);
	expect(run.requests).toHaveLength(1);
	expect(run.events.filter((e) => e.type === "tool.end" || e.type === "conversation.turn.completed")).toHaveLength(0);
	expect(run.session.readMessages().map((m) => m.role)).toEqual(["user", "assistant"]);
});

it("显式续跑沿用已提交工具结果，不复制输入或重做工具", async () => {
	const started = gate(),
		finish = gate();
	const effects: string[] = [];
	const run = await fixture(
		(n) => (n === 1 ? calls("read-once") : response("continued")),
		async ({ toolCallId }) => {
			effects.push(toolCallId);
			started.open();
			await finish.ready;
			return { content: [{ type: "text", text: "kept" }] };
		},
	);
	const first = run.session.prompt("read");
	await started.ready;
	run.host.requestStopAtCheckpoint(sessionId, run.host.getActiveTurnId(sessionId)!);
	finish.open();
	expect((await first).status).toBe("cancelled");
	await run.host.continue(sessionId);
	expect(run.requests[1].context.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "read-once" });
	const history = run.session.readHistory();
	expect(history.filter((e) => e.type === "message" && e.message.role === "user")).toHaveLength(1);
	await run.host.close();
	expect((await run.open(run.path)).session.readHistory()).toEqual(history);
	expect(effects).toEqual(["read-once"]);
});

it("重复工具 ID 在执行前失败，不能重复使用首个参数", async () => {
	const effects: string[] = [];
	const run = await fixture(
		(n) => (n === 1 ? calls("same", "same") : response("unexpected")),
		async ({ toolCallId }) => {
			effects.push(toolCallId);
			return { content: [] };
		},
	);
	expect(await run.session.prompt("read")).toMatchObject({
		status: "failed",
		error: { code: "AI_STREAM_PROTOCOL_FAILED" },
	});
	expect(effects).toEqual([]);
});

it("明确的限流等待期限不被短退避覆盖，凭证异常不外发", async () => {
	let allowed = false;
	const run = await fixture(
		() => response("", { code: "AI_RATE_LIMITED", retryAfterMs: 30000, retryable: true, message: key }),
		undefined,
		async () => {
			if (!allowed) throw new Error(key);
			return key;
		},
	);
	await expect(run.session.prompt("private")).rejects.toThrow(/credential/i);
	allowed = true;
	expect(await run.session.prompt("limited")).toMatchObject({ status: "failed", error: { code: "AI_RATE_LIMITED" } });
	expect(run.requests).toHaveLength(1);
	expect(JSON.stringify(run.events)).not.toContain(key);
});

it("实际 Tengen streamSimple 经注入传输完成请求，凭证不进入会话", async () => {
	const auth: string[] = [];
	const run = await fixture((_, options, context) =>
		streamSimple(model, context, {
			...options,
			fetch: async (_url, init) => {
				auth.push(new Headers(init?.headers).get("authorization") ?? "");
				const chunk = {
					id: "offline",
					choices: [{ index: 0, delta: { role: "assistant", content: "transport" }, finish_reason: "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		}),
	);
	expect((await run.session.prompt("test")).status).toBe("completed");
	expect(auth).toEqual([`Bearer ${key}`]);
	expect(run.session.readMessages().at(-1)).toMatchObject({ content: [{ text: "transport" }] });
	await run.host.close();
	expect((await readFile(run.path)).includes(key)).toBe(false);
});
