import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage as answer,
	createModels,
	type FauxResponseFactory,
	type FauxResponseStep,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineExtension,
	Harness,
	hook,
	MemoryStorage,
	type Storage,
	ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it, onTestFinished, vi } from "vitest";
import { key, rounds } from "./contracts.js";
import { type DurableChildPolicy, installChildren, preflightChildren, stopChildren } from "./index.js";

const policy: DurableChildPolicy = {
	revision: "review-v1",
	maxConcurrent: 1,
	maxQueued: 1,
	parentTools: [],
	roles: [{ type: "reviewer", instructions: "Review only", tools: [] }],
	authorize: ({ scope }) => !scope || scope === "src",
};
const item = { type: "reviewer", prompt: "inspect", summary: "review" };
function call(args: Parameters<typeof fauxToolCall>[1]) {
	return answer(fauxToolCall("subagent_master", args), { stopReason: "toolUse" });
}
const dispatch = call({ action: "dispatch", tasks: [item] });

function barrier() {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => {
		resolve = release;
	});
	return { promise, resolve };
}

async function setup(storage: Storage = new MemoryStorage(), binding = policy, holdAppend?: Promise<void>) {
	const fake = fauxProvider();
	const script = (parents: FauxResponseStep[], children: FauxResponseStep[]) => {
		const reply: FauxResponseFactory = (context, ...rest) => {
			const isParent = getCurrentTools(context.messages).some((tool) => tool.name === "subagent_master");
			const next = (isParent ? parents : children).shift();
			if (!next) throw new Error("Unexpected model request");
			return typeof next === "function" ? next(context, ...rest) : next;
		};
		fake.setResponses(Array.from({ length: parents.length + children.length }, () => reply));
	};
	const models = createModels();
	models.setProvider(fake.provider);
	const registry = createRegistry();
	if (holdAppend)
		registry.install(
			defineExtension({
				name: "test.checkpoint",
				hooks: [
					hook(ToolTask, {
						async beforeTool(call) {
							if (call.arguments.mode === "immediate") await holdAppend;
						},
					}),
				],
			}),
		);
	const reports: string[] = [];
	const extensions = installChildren(registry, binding, () => harness);
	const harness: Harness = await Harness.open(
		storage,
		{
			models,
			registry,
			settings: { extensions, retry: { enabled: false }, afterFailedRun: "keep" },
			onReport: (r) => reports.push(String(r.error)),
		},
		ctx,
	);
	onTestFinished(async () => {
		await harness.close(ctx);
		expect(reports).toEqual([]);
	});
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const start = (content = "start") => root.submit({ type: "input", content }, ctx);
	const run = async (content?: string) => {
		const sub = await start(content);
		await root.waitForIdle(ctx);
		expect(await sub.status(ctx)).toMatchObject({ status: "done" });
		return (await root.entries({ order: "ascending" }, 128, undefined, ctx)).items.flatMap((entry) => {
			const msg = entry.model?.[0];
			return msg?.role === "toolResult" ? [msg] : [];
		});
	};
	const settle = async () => {
		for (const row of await root.commit(rounds, ctx)) await harness.waitForTask(row.id, ctx);
	};
	return { storage, harness, root, fake, run, start, script, settle, history: () => root.commit(rounds, ctx) };
}

it("子模型仍在运行时父工具已返回稳定 ID，父请求独立完成", async () => {
	const { script, start, history, root, harness } = await setup();
	const entered = barrier();
	const release = barrier();
	script(
		[dispatch, answer("parent done")],
		[
			async () => {
				entered.resolve();
				await release.promise;
				return answer("child done");
			},
		],
	);
	const sub = await start();
	await entered.promise;
	try {
		const [round] = await history();
		expect(round.background).toBe(true);
		await root.waitForIdle(ctx);
		expect(await sub.status(ctx)).toMatchObject({ status: "done" });
		expect(JSON.stringify((await root.entries({}, 128, undefined, ctx)).items)).toContain(key(round.child));
		expect((await history())[0].state.status).toBe("sleeping");
	} finally {
		release.resolve();
		await harness.waitForTask((await history())[0].id, ctx);
	}
});

it("派发 → 真实子模型 → 父工具回执 → 关闭重开 → 原身份追加和按成功序号读取", async () => {
	const dir = await mkdtemp(join(import.meta.dirname, ".isolated-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const open = () => openNodeSqliteStorage(join(dir, "child.sqlite"));
	const first = await setup(await open());
	const seen: string[] = [];
	first.script(
		[dispatch, answer("parent received")],
		[
			(request) => {
				seen.push(JSON.stringify(request.messages));
				return answer("first result");
			},
		],
	);
	const outputs = await first.run();
	expect(outputs[0]).toMatchObject({ isError: false });
	expect(JSON.stringify(outputs)).not.toContain("first result");
	await first.settle();
	expect(seen).toHaveLength(1);
	expect(seen[0]).toContain("Review only");
	expect(seen[0]).not.toContain("subagent_master");
	const [initial] = await first.history();
	const id = key(initial.child);
	await first.harness.close(ctx);
	const storage = await open();
	await expect(preflightChildren(storage, policy)).resolves.toEqual(new Set([initial.child]));
	await expect(preflightChildren(storage, { ...policy, revision: "different" })).rejects.toThrow(/child/);
	const reloaded = await setup(storage);
	expect(reloaded.fake.state.callCount).toBe(0);
	reloaded.script([call({ action: "append", id, prompt: "again" }), answer("accepted")], [answer("second result")]);
	await reloaded.run("ask again");
	await reloaded.settle();
	reloaded.fake.setResponses([call({ action: "result", id, round: "all" }), answer("complete")]);
	const replies = await reloaded.run("results");
	expect(replies.at(-1)?.content).toEqual([
		{ type: "text", text: "first result" },
		{ type: "text", text: "second result" },
	]);
	expect((await reloaded.history()).map((r) => r.child)).toEqual([initial.child, initial.child]);
	expect(reloaded.fake.state.callCount).toBe(5);
	await expect(preflightChildren(storage, policy)).resolves.toEqual(new Set([initial.child]));
	const [origin, append] = await reloaded.history();
	vi.spyOn(storage, "scanTasks").mockResolvedValueOnce({
		items: [origin, { ...append, input: { ...append.input, scope: "other" } }],
	});
	await expect(preflightChildren(storage, policy)).rejects.toThrow(/child/);
});

it("子模型已结束但存储未确认时不交付、不释放预算，提交后按派发顺序继续", async () => {
	const { storage, run, fake, history, script, settle } = await setup();
	const entered = barrier();
	const release = barrier();
	const commit = storage.commit.bind(storage);
	vi.spyOn(storage, "commit").mockImplementation(async (batches, receive, context) => {
		if (
			batches.some((batch) =>
				batch.some(
					(write) =>
						write.type === "submission" &&
						write.value.requestId?.startsWith("child:") &&
						write.value.status === "done",
				),
			)
		) {
			entered.resolve();
			await release.promise;
		}
		return commit(batches, receive, context);
	});
	const started: string[] = [];
	script(
		[call({ action: "dispatch", tasks: [item, { ...item, prompt: "second" }] }), answer("done")],
		[
			...["first answer", "second answer"].map((text) => () => {
				started.push(text);
				return answer(text);
			}),
		],
	);
	const pending = run();
	await entered.promise;
	try {
		expect(started).toEqual(["first answer"]);
		const records = await storage.scanTasks({ kind: "tengen.child" }, 10, undefined, ctx);
		expect(records.items.map((r) => r.state.status)).toEqual(["sleeping", "waiting"]);
	} finally {
		release.resolve();
	}
	await pending;
	await settle();
	expect(started).toEqual(["first answer", "second answer"]);
	expect((await history()).map((r) => r.state.outcome?.status)).toEqual(["completed", "completed"]);
	expect(fake.state.callCount).toBe(4);
});

it("按原生 Task 前驱占位；排队期间撤权不再发起模型请求", async () => {
	let enabled = true;
	const { storage, fake, start, root, history, script, settle } = await setup(undefined, {
		...policy,
		authorize: () => enabled,
	});
	const gate = barrier();
	const entered = barrier();
	script(
		[call({ action: "dispatch", tasks: [item, { ...item, prompt: "queued" }] }), answer("parent")],
		[
			async () => {
				entered.resolve();
				await gate.promise;
				return answer("revoked");
			},
		],
	);
	await start();
	await entered.promise;
	const [running, waiting] = await history();
	expect(running.state).toMatchObject({ status: "sleeping", checkpoint: { phase: "receipt" } });
	expect(waiting.state).toMatchObject({ status: "waiting", on: [running.id] });
	enabled = false;
	gate.resolve();
	await root.waitForIdle(ctx);
	await settle();
	const ended = await history();
	expect(ended.map((r) => r.state.outcome?.status)).toEqual(["failed", "failed"]);
	// 重放前驱终态事务刚落盘、调度器尚未将 waiting 改为 pending 的边界。
	vi.spyOn(storage, "scanTasks").mockResolvedValueOnce({ items: [ended[0], waiting] });
	const allowed = new Set<typeof waiting.id>();
	await expect(preflightChildren(storage, policy, undefined, allowed)).resolves.toEqual(
		new Set([running.child, waiting.child]),
	);
	expect(allowed).toEqual(new Set([waiting.id]));
	expect(fake.state.callCount).toBe(3);
});

it("同子轮失败后弃用其等待期间的排队，之后新追加可独立恢复", async () => {
	const { script, history, run, settle, fake } = await setup();
	const started = barrier(),
		release = barrier();
	script(
		[dispatch, answer("accepted")],
		[
			async () => {
				started.resolve();
				await release.promise;
				return answer("no", { stopReason: "error", errorMessage: "failure" });
			},
		],
	);
	await run();
	await started.promise;
	const id = key((await history())[0].child);
	script([call({ action: "append", id, prompt: "stale" }), answer("queued")], [answer("must not run")]);
	await run("append");
	release.resolve();
	await settle();
	expect((await history()).map((r) => r.state.outcome?.status)).toEqual(["failed", "aborted"]);
	expect(fake.state.callCount).toBe(5);
	script([call({ action: "append", id, prompt: "fresh" }), answer("ok")], [answer("resumed")]);
	await run("again");
	await settle();
	expect((await history()).at(-1)?.state.outcome?.status).toBe("completed");
});

it("同一子任务的后续轮只能消耗排队预算，不能借其它执行槽插队", async () => {
	const { script, run, history, settle } = await setup(undefined, { ...policy, maxConcurrent: 2, maxQueued: 0 });
	const started = barrier();
	const release = barrier();
	script(
		[dispatch, answer("accepted")],
		[
			async () => {
				started.resolve();
				await release.promise;
				return answer("done");
			},
		],
	);
	await run();
	await started.promise;
	try {
		const id = key((await history())[0].child);
		script(
			[call({ action: "result", id }), call({ action: "append", id, prompt: "again" }), answer("inspected")],
			[],
		);
		const replies = await run("inspect");
		expect(replies.at(-2)).toMatchObject({
			isError: false,
			details: { result_status: "not_ready", result_count: 0 },
		});
		expect(replies.at(-1)).toMatchObject({ isError: true, content: [{ text: JSON.stringify("QUEUE_FULL") }] });
		expect(await history()).toHaveLength(1);
	} finally {
		release.resolve();
		await settle();
	}
});

it.each(["duplicate", "traversal", "overlap", "todos", "model", "thinking"] as const)(
	"角色配置与作用域不能越界：%s",
	async (kind) => {
		const { script, run, history } = await setup(undefined, {
			...policy,
			roles: [{ ...policy.roles[0], writable: true }],
			authorize: () => true,
		});
		const alternatives: Record<string, Record<string, string | string[]>> = {
			duplicate: { name: "REVIEW" },
			traversal: { scope: "../other" },
			overlap: { scope: "Src/tools" },
			todos: { todos: ["todo"] },
			model: { model: "other" },
			thinking: { thinking_level: "high" },
		};
		const extra = alternatives[kind];
		script(
			[
				call({
					action: "dispatch",
					tasks: [
						{ ...item, name: "review", scope: "src" },
						{ ...item, scope: "tests", ...extra },
					],
				}),
				answer("rejected"),
			],
			[],
		);
		expect((await run())[0]).toMatchObject({ isError: true });
		expect(await history()).toEqual([]);
	},
);

it.each(["capacity", "grant", "scope"])("整批拒绝 %s 不产生任何子会话和子请求", async (reason) => {
	const { run, fake, storage } = await setup(
		undefined,
		reason === "grant"
			? {
					...policy,
					roles: [{ type: "reviewer", instructions: "review", tools: ["write"] }],
				}
			: policy,
	);
	const tasks =
		reason === "capacity" ? [item, item, item] : [item, { ...item, scope: reason === "scope" ? "other" : "src" }];
	fake.setResponses([call({ action: "dispatch", tasks }), answer("rejected")]);
	const [reply] = await run();
	expect(reply.isError).toBe(true);
	expect(reply.content[0]).toMatchObject({
		text: JSON.stringify(reason === "capacity" ? "QUEUE_FULL" : "CHILD_DENIED"),
	});
	expect((await storage.scanConversations({}, 10, undefined, ctx)).items).toHaveLength(1);
	expect(fake.state.callCount).toBe(2);
});

it.each(["parent", "child"])("%s 取消等待真实子任务停止且不产生成功序号", async (target) => {
	const { start, fake, root, history, harness, storage, script } = await setup();
	const entered = barrier();
	const stopped = barrier();
	script(
		[dispatch, answer("accepted")],
		[
			async (_, options) => {
				entered.resolve();
				options?.signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
				await stopped.promise;
				return answer("late");
			},
		],
	);
	await start();
	await entered.promise;
	const [round] = await history();
	await expect(preflightChildren(storage, policy)).rejects.toThrow(/child/);
	await root.waitForIdle(ctx);
	await root.abort(ctx);
	expect((await history())[0].state.status).toBe("sleeping");
	if (target === "parent") await root.abort(ctx, { background: true });
	else await stopChildren(harness, [key(round.child)]);
	await stopped.promise;
	await root.waitForIdle(ctx);
	expect((await history())[0].state).toMatchObject({ status: "terminal", outcome: { status: "aborted" } });
	expect(fake.state.callCount).toBe(3);
});

it("原生工具检查点接收即时补充，独立子工具不能调用父工具，合入的回答只编号一次", async () => {
	const entered = barrier();
	const release = barrier();
	const read = { name: "read", description: "child read", inputSchema: { type: "object", properties: {} } };
	const grants: string[] = [];
	const binding: DurableChildPolicy = {
		...policy,
		parentTools: ["read"],
		roles: [{ ...policy.roles[0], tools: ["read"] }],
		tools: [read],
		bindTool(grant) {
			return {
				...read,
				label: read.name,
				async execute({ sessionId }) {
					grants.push(`${grant.id}:${sessionId}`);
					entered.resolve();
					await release.promise;
					return { content: [{ type: "text", text: "approved" }] };
				},
			};
		},
	};
	const { fake, run, history, storage, script, settle } = await setup(undefined, binding, entered.promise);
	script([dispatch, answer("received")], [answer("first")]);
	await run();
	await settle();
	const [initial] = await history();
	const id = key(initial.child);
	const requests: string[][] = [];
	const contexts: string[] = [];
	script(
		[
			answer(
				[
					fauxToolCall("subagent_master", { action: "append", id, prompt: "read now" }, { id: "queue" }),
					fauxToolCall(
						"subagent_master",
						{ action: "append", id, mode: "immediate", prompt: "include title" },
						{ id: "steer" },
					),
				],
				{ stopReason: "toolUse" },
			),
			answer("received"),
		],
		[
			(request) => {
				requests.push(getCurrentTools(request.messages).map((t) => t.name));
				return answer(fauxToolCall("read", {}), { stopReason: "toolUse" });
			},
			(request) => {
				contexts.push(JSON.stringify(request.messages));
				return answer("combined");
			},
		],
	);
	const pending = run("append");
	await entered.promise;
	try {
		await vi.waitFor(async () =>
			expect((await history()).filter((r) => r.state.status === "sleeping")).toHaveLength(2),
		);
	} finally {
		release.resolve();
	}
	await pending;
	await settle();
	fake.setResponses([call({ action: "result", id, round: "all" }), answer("received")]);
	const replies = await run("results");
	expect(requests).toEqual([["read"]]);
	expect(grants).toEqual([`${id}:${id}`]);
	expect(contexts[0]).toContain("include title");
	expect(replies.at(-1)?.content).toEqual([
		{ type: "text", text: "first" },
		{ type: "text", text: "combined" },
	]);
	await expect(preflightChildren(storage, binding)).resolves.toEqual(new Set([initial.child]));
});

it("子工具参数校验期间撤权：宿主执行零次，父工具不交付成功结果", async () => {
	let valid = true;
	let starts = 0;
	const read = { name: "read", description: "child read", inputSchema: { type: "object", properties: {} } };
	const { run, fake, history, script, settle } = await setup(undefined, {
		...policy,
		parentTools: ["read"],
		roles: [{ ...policy.roles[0], tools: ["read"] }],
		tools: [read],
		authorize: () => valid,
		bindTool: () => ({
			...read,
			label: read.name,
			validateInput(input) {
				valid = false;
				return input;
			},
			async execute() {
				starts++;
				return { content: [{ type: "text", text: "forbidden" }] };
			},
		}),
	});
	script([dispatch, answer("parent done")], [answer(fauxToolCall("read", {}), { stopReason: "toolUse" })]);
	await run();
	await settle();
	expect(starts).toBe(0);
	expect((await history())[0].state.outcome?.status).toBe("failed");
	expect(fake.state.callCount).toBe(3);
});

it("后续失败不得覆盖前一次成功正文或增加序号", async () => {
	const { run, fake, history, script, settle } = await setup();
	script([dispatch, answer("received")], [answer("good")]);
	await run();
	await settle();
	const id = key((await history())[0].child);
	script(
		[call({ action: "append", id, prompt: "second" }), answer("received")],
		[answer("discard", { stopReason: "error", errorMessage: "failure" })],
	);
	await run("follow up");
	await settle();
	fake.setResponses([
		call({ action: "result", id, round: 2 }),
		call({ action: "result", id, round: "last" }),
		answer("finished"),
	]);
	const replies = await run("again");
	expect((await history()).map((r) => r.state.outcome?.status)).toEqual(["completed", "failed"]);
	expect(replies.at(-2)).toMatchObject({ isError: true, content: [{ text: JSON.stringify("ROUND_OUT_OF_RANGE") }] });
	expect(replies.at(-1)?.content).toEqual([{ type: "text", text: "good" }]);
});

it("缺少父 Task、子会话或原提交时拒绝恢复，不补发", async () => {
	const { run, fake, storage, history, script, settle } = await setup();
	script([dispatch, answer("ok")], [answer("final")]);
	await run();
	await settle();
	const [round] = await history();
	const task = storage.task.bind(storage);
	const missing = vi
		.spyOn(storage, "task")
		.mockImplementation(async (id, context) => (id === round.input.parent ? undefined : task(id, context)));
	await expect(preflightChildren(storage, policy)).rejects.toThrow(/child/);
	missing.mockRestore();
	const conversations = await storage.scanConversations({}, 10, undefined, ctx);
	vi.spyOn(storage, "scanConversations").mockResolvedValueOnce({ items: conversations.items.slice(0, 1) });
	await expect(preflightChildren(storage, policy)).rejects.toThrow(/child/);
	vi.spyOn(storage, "scanConversations").mockResolvedValueOnce({ items: conversations.items.slice(0, 1) });
	vi.spyOn(storage, "scanTasks").mockResolvedValueOnce({ items: [] });
	await expect(preflightChildren(storage, policy)).rejects.toThrow(/child/);
	vi.spyOn(storage, "scanSubmissions").mockResolvedValueOnce({ items: [] });
	await expect(preflightChildren(storage, policy)).rejects.toThrow(/child/);
	expect(fake.state.callCount).toBe(3);
});
