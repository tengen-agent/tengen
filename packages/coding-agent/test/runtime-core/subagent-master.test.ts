import type {
	ConversationDocument,
	RuntimeActiveSession,
	RuntimeCustomEntryInput,
	SessionConfig,
	SessionEvent,
} from "@tengen/runtime-core";
import type { SubagentChildHandle } from "@tengen/runtime-subagents";
import { describe, expect, it, vi } from "vitest";
import { createCodingAgentSubagentChildHandle } from "../../src/composition/subagent/child-handle.js";
import { CodingAgentSubagentRuntime } from "../../src/composition/subagent/runtime.js";
import { evaluatePlanModeToolCall } from "../../src/features/plan-mode/plan-mode-tool-policy.js";
import { defaultSubagentSettings } from "../../src/runtime-contracts/subagent-catalog.js";

const model = { id: "default", provider: "fake", reasoning: false } as NonNullable<SessionConfig["model"]>;
function createFixture(
	createChild?: (id: string) => SubagentChildHandle,
	reopen?: (id: string) => SubagentChildHandle,
) {
	const settings = defaultSubagentSettings();
	settings.maxConcurrent = 1;
	const entries: RuntimeCustomEntryInput[] = [];
	const pending = new Map<string, (body: string) => void>();
	const received: string[] = [];
	let sequence = 0,
		plan = false;
	function child(id: string): SubagentChildHandle {
		let result = "";
		return {
			sessionId: id,
			sessionFile: `/root/.subagents/parent/${id}`,
			async prompt(text) {
				received.push(text);
				result = await new Promise<string>((resolve) => pending.set(id, resolve));
				pending.delete(id);
			},
			getLastAssistantText: () => result,
			isStreaming: () => pending.has(id),
			abort: () => pending.get(id)?.(""),
			waitForIdle: async () => {},
			dispose: () => {},
			subscribe: () => () => {},
			sendMessage: async () => {},
			followUp: async () => {},
			tryInject: async (message) => {
				received.push(message);
				return true;
			},
		};
	}
	async function start() {
		const runtime = new CodingAgentSubagentRuntime({
			parentSessionId: "parent",
			createEntryId: () => `id-${++sequence}`,
			readParentMessages: async () => [],
			managed: {
				readCatalog: () => ({ settings, plugins: [] }),
				readModel: () => model,
				readModels: () => [model, { ...model, id: "other" }],
				readMode: () => "full-access",
				readThinkingLevel: () => "off",
				readSkills: () => null,
				readTools: () => ["read", "edit", "todo"],
				isPlan: () => plan,
			},
			createChild: async (req, type) => {
				expect(type.profile.selectedModel?.provider).toBe("fake");
				return (createChild ?? child)(req.reservedId!);
			},
			reopenChild: async (s) => (reopen ?? child)(s.id),
		});
		const doc: ConversationDocument = {
			identity: { sessionId: "parent", createdAt: 1 },
			revision: entries.length,
			activeLeafId: null,
			journalVersion: 0,
			entries: entries.map((e) => ({
				type: "custom",
				id: e.entryId,
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				customType: e.customType,
				data: e.data,
			})),
		};
		await runtime.initialize(doc, {
			appendCustomEntry: async (e) => {
				entries.push(e);
			},
		});
		const tools = runtime.readTools();
		expect(tools.map((t) => t.name)).toEqual(["subagent_master"]);
		const call = (action: string, input: Record<string, unknown> = {}) =>
			tools[0].execute({
				sessionId: "parent",
				turnId: "turn",
				signal: new AbortController().signal,
				toolCallId: "origin",
				input: { action, ...input },
			});
		return { runtime, call };
	}
	return {
		start,
		settings,
		pending,
		received,
		enterPlan: () => {
			plan = true;
		},
	};
}
const task = { type: "reviewer", name: "核查", summary: "检查调用链", prompt: "检查调用链并报告" };
function sessionChild(
	id: string,
	run: (text: string, end: () => void) => Promise<unknown>,
	retryWithOutcome?: RuntimeActiveSession["retryWithOutcome"],
) {
	const listeners = new Set<(event: SessionEvent) => void>();
	const session = {
		sessionId: id,
		retryWithOutcome,
		subscribe(listener: (event: SessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		readMessages: () => [],
		readState: () => ({ isStreaming: false }),
		prompt: ({ text }: { text: string }) =>
			run(text, () => {
				for (const listener of listeners)
					listener({ type: "session.lifecycle", phase: "agent_end" } as SessionEvent);
			}),
		abort: async () => {},
		dispose: async () => {},
	} as unknown as RuntimeActiveSession;
	return createCodingAgentSubagentChildHandle({
		session,
		sessionFile: `memory/${id}`,
		appendContext() {},
		deliverContext: async () => {},
		disposeComposition: async () => {},
	});
}

describe("subagent_master", () => {
	it("重开父会话后恢复原失败任务，沿用权限，不向子代理追加消息", async () => {
		const failed = {
			status: "failed" as const,
			error: {
				code: "AI_TRANSPORT_FAILED",
				message: "gateway failure",
				retryable: true,
				origin: "provider" as const,
			},
		};
		const prompts: string[] = [];
		const run = async (text: string) => {
			prompts.push(text);
			return failed;
		};
		let attempts = 0;
		const { start, settings } = createFixture(
			(id) => sessionChild(id, run),
			(id) =>
				sessionChild(id, run, async () => {
					attempts++;
					return attempts === 1 ? failed : { status: "completed" };
				}),
		);
		const parent = await start();
		await parent.call("dispatch", { tasks: [task] });
		await vi.waitFor(() => expect(parent.runtime.list()[0].status).toBe("failed"));
		const { id, generation } = parent.runtime.list()[0];
		await parent.runtime.dispose();
		const { runtime } = await start();
		try {
			expect(() => runtime.retryFailed(id, generation + 1)).toThrow("STALE");
			settings.overrides.reviewer = { enabled: false };
			expect(() => runtime.retryFailed(id, generation)).toThrow("TYPE_DISABLED");
			delete settings.overrides.reviewer;
			runtime.retryFailed(id, generation);
			await vi.waitFor(() =>
				expect(runtime.list()[0]).toMatchObject({
					id,
					status: "failed",
					generation: 2,
					errorCode: failed.error.code,
				}),
			);
			expect(() => runtime.retryFailed(id, generation)).toThrow("STALE");
			runtime.retryFailed(id, 2);
			await vi.waitFor(() => expect(runtime.list()[0]).toMatchObject({ id, status: "completed", generation: 3 }));
			expect(prompts).toEqual([task.prompt]);
			expect(attempts).toBe(2);
		} finally {
			await runtime.dispose();
		}
	});
	it("结束信号先到时仍等首轮回执，续做只启动一次", async () => {
		let release!: () => void;
		const receipt = new Promise<void>((resolve) => {
			release = resolve;
		});
		let earlyEnd!: () => void;
		const prompts: string[] = [];
		const { start } = createFixture((id) =>
			sessionChild(id, async (text, end) => {
				prompts.push(text);
				if (prompts.length === 1) {
					earlyEnd = end;
					await receipt;
				}
				return { status: "completed" };
			}),
		);
		const { runtime, call } = await start();
		await call("dispatch", { tasks: [task] });
		const { id } = runtime.list()[0];
		await call("append", { id, prompt: "追加" });
		await vi.waitFor(() => expect(prompts).toEqual([task.prompt]));
		earlyEnd();
		await call("list");
		expect(runtime.list()[0]).toMatchObject({ generation: 0, status: "running", queuedCount: 1 });
		release();
		await vi.waitFor(() => expect(runtime.list()[0]).toMatchObject({ generation: 2, status: "completed" }));
		expect(prompts.slice(1)).toEqual(["追加"]);
		await runtime.dispose();
	});

	it.each(["failed", "cancelled", "throw"])("真实回执或抛错优先于结束事件：%s", async (mode) => {
		const error = { code: "SESSION_BUSY", message: "Session busy", details: { secret: "private" } };
		const { start } = createFixture((id) =>
			sessionChild(id, async (_, end) => {
				if (mode === "throw") throw error;
				end();
				return { status: mode, error };
			}),
		);
		const { runtime, call } = await start();
		await call("dispatch", { tasks: [task] });
		await vi.waitFor(() => expect(runtime.list()[0].generation).toBe(1));
		const expected =
			mode === "cancelled"
				? { status: "interrupted" }
				: { status: "failed", errorCode: "SESSION_BUSY", errorMessage: "Session busy" };
		expect(runtime.list()[0]).toMatchObject({ ...expected, resultCount: 0 });
		await runtime.dispose();
		const restored = await start();
		expect(restored.runtime.list()[0]).toMatchObject(expected);
		const { id } = restored.runtime.list()[0];
		const read = await restored.call("result", { id });
		expect(read.isError).not.toBe(true);
		expect(read.details).toMatchObject({ status: expected.status, result_status: "unavailable", result_count: 0 });
		if (mode !== "cancelled") {
			expect(read.details).toMatchObject({ error: { code: error.code, message: error.message } });
			expect(JSON.stringify(read)).not.toContain("private");
		}
		await restored.runtime.dispose();
	});
	it("提前读取返回状态，正文可重复读取，空白回复与参数错误分开处理", async () => {
		const { start, pending } = createFixture();
		const { runtime, call } = await start();
		await call("dispatch", { tasks: [task, { ...task, name: "另一项" }] });
		const [a, b] = runtime.list();
		await vi.waitFor(() => expect(pending.has(a.id)).toBe(true));
		for (const [id, status] of [
			[a.id, "running"],
			[b.id, "queued"],
		]) {
			const read = await call("result", { id });
			expect(read.isError).not.toBe(true);
			expect(read.details).toMatchObject({ status, result_status: "not_ready", result_count: 0 });
			expect(read.content).toEqual([{ type: "text", text: expect.stringContaining("automatically") }]);
		}
		await expect(call("result", { id: a.id, round: "all", limit: 2 })).rejects.toThrow("Choose one round");
		pending.get(a.id)!("正文");
		await vi.waitFor(() => expect(pending.has(b.id)).toBe(true));
		pending.get(b.id)!("  ");
		await vi.waitFor(() => expect(runtime.list()[1].status).toBe("completed"));
		expect((await call("result", { id: b.id, round: "all" })).details).toMatchObject({
			status: "completed",
			result_status: "empty",
		});
		expect((await call("result", { id: a.id })).content).toEqual([{ type: "text", text: "正文" }]);
		expect((await call("result", { id: a.id, round: 1 })).content).toEqual([{ type: "text", text: "正文" }]);
		await expect(call("result", { id: a.id, round: 2 })).rejects.toThrow("ROUND_OUT_OF_RANGE");
		await expect(call("result", { id: a.id, offset: 2 })).rejects.toThrow("OFFSET_OUT_OF_RANGE");
		await runtime.dispose();
	});

	it("查询会话容量并在超限时整体拒收，不污染历史和别名", async () => {
		const { settings, start, pending, enterPlan } = createFixture();
		settings.maxQueued = 1;
		const { runtime, call } = await start();
		expect((await call("capacity")).details).toEqual({
			max_concurrent: 1,
			max_queued: 1,
			active_count: 0,
			running_count: 0,
			pending_count: 0,
			available_slots: 1,
			queued_count: 0,
			available_queue_slots: 1,
			max_batch_size: 8,
			scheduling_policy: "fifo",
		});
		await call("dispatch", { tasks: [task] });
		const id = runtime.list()[0].id;
		await vi.waitFor(() => expect(pending.has(id)).toBe(true));
		const second = { ...task, name: "第二项" };
		await expect(call("dispatch", { tasks: [second, { ...task, name: "第三项" }] })).rejects.toThrow("QUEUE_FULL");
		expect(runtime.list()).toHaveLength(1);
		expect((await call("dispatch", { tasks: [second] })).details).toMatchObject([{ status: "queued" }]);
		enterPlan();
		expect(evaluatePlanModeToolCall("subagent_master", { action: "capacity" }).allowed).toBe(true);
		expect((await call("capacity")).details).toMatchObject({
			running_count: 1,
			active_count: 1,
			available_slots: 0,
			queued_count: 1,
			available_queue_slots: 0,
		});
		await expect(call("capacity", { id })).rejects.toThrow("Invalid");
		await runtime.dispose();
	});
	it("派发、即时补充、排队续做、停止另一项、按轮读取及重启后继续", async () => {
		const { start, pending, received, settings } = createFixture();
		settings.overrides.reviewer = {
			models: { allowParent: false, choices: [{ modelKey: "fake/other", levels: [] }], default: "fake/other" },
		};
		const { runtime, call } = await start();
		expect((await call("list_types")).details).toMatchObject(
			["explorer", "reviewer", "implementer", "tester", "ui-designer"].map((type) => ({ type })),
		);
		const response = await call("dispatch", { tasks: [task, { ...task, type: "explorer", name: "定位" }] });
		const [a, b] = runtime.list();
		expect(response.details).toMatchObject([
			{ id: a.id, model: "fake/other", name: "核查" },
			{ id: b.id, status: "queued" },
		]);
		await vi.waitFor(() => expect(pending.has(a.id)).toBe(true));
		await call("append", { id: a.id, mode: "immediate", prompt: "补充" });
		expect(received).toContain("补充");
		await call("append", { id: a.id, mode: "queue", prompt: "复核", summary: "第二项" });
		expect((await call("stop", { ids: [b.id, "foreign"] })).details).toMatchObject([
			{ status: "interrupted" },
			{ error: "NOT_FOUND" },
		]);
		pending.get(a.id)!("首轮");
		await vi.waitFor(() => expect(received).toContain("复核"));
		expect((await call("result", { id: a.id })).content).toEqual([{ type: "text", text: "首轮" }]);
		pending.get(a.id)!("次轮");
		await vi.waitFor(() => expect(runtime.list()[0].resultCount).toBe(2));
		expect((await call("list")).details).toMatchObject([
			{ id: a.id, result_count: 2, summary: "第二项" },
			{ id: b.id, result_count: 0 },
		]);
		await runtime.dispose();
		const reopened = await start();
		expect((await reopened.call("result", { id: a.id, round: "all" })).content).toEqual([
			{ type: "text", text: "首轮" },
			{ type: "text", text: "次轮" },
		]);
		expect((await reopened.call("result", { id: a.id, round: 1 })).content).toEqual([{ type: "text", text: "首轮" }]);
		expect(reopened.runtime.clearFinished()).toBe(2);
		expect(reopened.runtime.list()).toHaveLength(0);
		expect((await reopened.call("result", { id: a.id })).content).toEqual([{ type: "text", text: "次轮" }]);
		await reopened.call("append", { id: a.id, prompt: "重开" });
		await vi.waitFor(() => expect(received).toContain("重开"));
		pending.get(a.id)!("第三轮");
		await vi.waitFor(() => expect(reopened.runtime.list()[0].resultCount).toBe(3));
		await reopened.runtime.dispose();
	});
	it("排队期间禁用职责后不执行追加，保留首轮正文及范围读取", async () => {
		const { start, pending, settings, received } = createFixture();
		const { runtime, call } = await start();
		await call("dispatch", { tasks: [task] });
		const id = runtime.list()[0].id;
		await vi.waitFor(() => expect(pending.has(id)).toBe(true));
		await call("append", { id, prompt: "不应执行" });
		settings.overrides.reviewer = { enabled: false };
		pending.get(id)!("x".repeat(17000));
		await vi.waitFor(() => expect(runtime.list()[0].status).toBe("failed"));
		expect(received).toEqual([expect.stringContaining(task.prompt)]);
		expect(runtime.list()[0].resultCount).toBe(1);
		await expect(call("result", { id })).rejects.toThrow("RESULT_TOO_LARGE");
		expect((await call("result", { id, round: 1, offset: 16998, limit: 2 })).content).toEqual([
			{ type: "text", text: "xx" },
		]);
		await runtime.dispose();
	});
	it("继承 MCP 的只读职责可直接并行派发，也不与写入任务争用范围", async () => {
		const { start, settings } = createFixture();
		settings.overrides.explorer = { mcp: { mode: "inherit" } };
		const { runtime, call } = await start();
		const explore = { ...task, type: "explorer" };
		await call("dispatch", {
			tasks: [
				{ ...explore, name: "甲" },
				{ ...explore, name: "乙" },
			],
		});
		await call("dispatch", {
			tasks: [
				{ ...explore, name: "丙", scope: "packages" },
				{ ...task, type: "implementer", name: "丁", scope: "packages/a" },
			],
		});
		expect(runtime.list().map((s) => s.alias)).toEqual(["甲", "乙", "丙", "丁"]);
		await runtime.dispose();
	});
	it("list_types 标明哪些职责并行时需要写入范围", async () => {
		const { start, settings } = createFixture();
		settings.overrides.explorer = { mcp: { mode: "inherit" } };
		const { runtime, call } = await start();
		expect((await call("list_types")).details).toMatchObject([
			{ type: "explorer", capabilities: { needs_scope_in_parallel: false } },
			{ type: "reviewer", capabilities: { needs_scope_in_parallel: false } },
			{ type: "implementer", capabilities: { needs_scope_in_parallel: true } },
			{ type: "tester" },
			{ type: "ui-designer", capabilities: { needs_scope_in_parallel: true } },
		]);
		await runtime.dispose();
	});
	it("并行写入缺少范围或范围重叠时指明任务，并整批拒收", async () => {
		const { start } = createFixture();
		const { runtime, call } = await start();
		const write = (name: string, scope?: string) => ({
			...task,
			type: "implementer",
			name,
			...(scope ? { scope } : {}),
		});
		await expect(
			call("dispatch", { tasks: [task, write("甲", "packages/a"), write("乙"), write("丙")] }),
		).rejects.toThrow(/tasks\[2\] \(implementer: edit\), tasks\[3\] \(implementer: edit\).*scope/);
		await expect(
			call("dispatch", { tasks: [task, write("甲", "packages/a/src"), write("乙", "packages/a")] }),
		).rejects.toThrow(/tasks\[1\] "packages\/a\/src".*tasks\[2\] "packages\/a"/);
		expect(runtime.list()).toEqual([]);
		await call("dispatch", { tasks: [write("甲")] });
		await call("dispatch", { tasks: [write("乙", "packages/a"), write("丙", "packages/ab")] });
		expect(runtime.list()).toHaveLength(3);
		await runtime.dispose();
	});
	it("拒绝未知动作、冒用名称、越权模型、混合写入批次且不产生任何任务", async () => {
		const { start, settings, enterPlan } = createFixture();
		const { runtime, call } = await start();
		await expect(call("stop", { ids: [] })).rejects.toThrow();
		await expect(call("result", { id: "elsewhere" })).rejects.toThrow("NOT_FOUND");
		await expect(call("dispatch", { tasks: [task, task] })).rejects.toThrow("IDENTITY_CONFLICT");
		await expect(call("dispatch", { tasks: [{ ...task, model: "fake/other" }] })).rejects.toThrow(
			"MODEL_NOT_ALLOWED",
		);
		enterPlan();
		settings.overrides.explorer = { tools: { mode: "allow", names: ["edit"] } };
		expect(evaluatePlanModeToolCall("subagent_master", { action: "unsupported" }).allowed).toBe(false);
		await expect(call("dispatch", { tasks: [task, { ...task, type: "explorer", name: "写入" }] })).rejects.toThrow(
			"POLICY_DENIED",
		);
		expect(runtime.list()).toEqual([]);
		await runtime.dispose();
	});
});
