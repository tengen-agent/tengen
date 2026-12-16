import { Type } from "@sinclair/typebox";
import type { AIErrorDetails, ToolCall } from "@tengen/ai";
import { emptyHookDispatchOutcome } from "@tengen/ecosystem-adapter/hooks";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readCodingAgentSubagentsObservation } from "../../src/composition/subagent/subagent-session-extension-contract.js";
import { defaultSubagentSettings } from "../../src/runtime-contracts/subagent-catalog.js";
import { assistant, type BaselineOptions, type createBaselineSession, type ModelCall } from "./baseline-session.js";
import { gate, parallelTools } from "./parallel-tools.js";

type Run = Awaited<ReturnType<typeof createBaselineSession>>;
const usage = { input: 13, output: 5, cacheRead: 3, cacheWrite: 1 };
const input = { text: "question", messageId: "request-1" };
const results = [
	{
		role: "toolResult",
		toolCallId: "first",
		toolName: "lookup",
		isError: false,
		content: [{ type: "text", text: "result:alpha" }],
	},
	{
		role: "toolResult",
		toolCallId: "second",
		toolName: "lookup",
		isError: false,
		content: [{ type: "text", text: "result:beta" }],
	},
];

function pluginTool(name: string) {
	return {
		name,
		id: name,
		pluginId: "test-plugin",
		handlerId: `${name}-handler`,
		description: "Record a value",
		parameters: Type.Object({ value: Type.String() }),
		scope_use: ["cli"],
	};
}

function call(name: string, id: string, args: ToolCall["arguments"]): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

async function verify(run: Run, terminals: ("completed" | "cancelled" | "failed")[], requests: number) {
	const { events, session, sessionId } = run;
	const starts = events.filter((e) => e.type === "conversation.turn.started");
	const turnIds = starts.map((e) => e.turnId);
	expect(starts).toHaveLength(terminals.length);
	expect(new Set(turnIds).size).toBe(terminals.length);
	const turn = (id?: string) => `turn-${turnIds.indexOf(id ?? "") + 1}`;
	expect(
		events
			.filter(
				(e) =>
					e.type === "conversation.turn.completed" ||
					e.type === "conversation.turn.cancelled" ||
					e.type === "conversation.turn.failed",
			)
			.map((e) => [turn(e.turnId), e.type]),
	).toEqual(terminals.map((terminal, i) => [`turn-${i + 1}`, `conversation.turn.${terminal}`]));
	const appended = events.filter((e) => e.type === "conversation.message.appended");
	const doc = session.readDocument();
	const messages = doc.entries.filter((e) => e.type === "message");
	expect(messages).toMatchObject(appended.map((e) => ({ id: e.entryId, messageId: e.messageId, turnId: e.turnId })));
	expect(messages.map((e) => e.message)).toEqual(appended.map((e) => e.message));
	expect(messages[0]).toMatchObject({ messageId: input.messageId, parentId: null });
	const messageIds = appended.map((e) => e.messageId);
	expect(new Set(messageIds).size).toBe(messages.length);
	expect(new Set(messages.map((e) => e.id)).size).toBe(messages.length);
	const message = (id?: string) => `message-${messageIds.indexOf(id ?? "") + 1}`;
	// 按第一次提交分配别名。恢复不能另起一张 ID 表，否则错配的 ID 也能得到相同的序号。
	const live = events.flatMap((e) => {
		if (e.type === "conversation.message.appended") return [[turn(e.turnId), message(e.messageId), e.message.role]];
		if (
			e.type === "conversation.turn.started" ||
			e.type === "conversation.turn.completed" ||
			e.type === "conversation.turn.cancelled" ||
			e.type === "conversation.turn.failed"
		)
			return [[turn(e.turnId), e.type.slice("conversation.".length)]];
		return [];
	});
	for (const e of appended) {
		expect(e.messageId).toBeTruthy();
		expect(turnIds).toContain(e.turnId);
		if (e.message.role === "assistant") expect(e.message.usage).toMatchObject({ ...usage, totalTokens: 22 });
	}
	const history = session.readHistory();
	await run.reopen();
	expect(run.session.sessionId).toBe(sessionId);
	expect(run.session.readDocument().entries.filter((e) => e.type === "message")).toEqual(messages);
	expect(run.session.readHistory()).toEqual(history);
	expect(run.session.readState().isStreaming).toBe(false);
	const journal = await run.readJournal();
	const persisted = journal.flatMap((e) => {
		if (e.type === "message.appended") return [[turn(e.turnId), message(e.messageId), e.message.role]];
		if (
			e.type === "turn.started" ||
			e.type === "turn.completed" ||
			e.type === "turn.cancelled" ||
			e.type === "turn.failed"
		)
			return [[turn(e.turnId), e.type]];
		return [];
	});
	expect(persisted).toEqual(live);
	expect(run.calls).toHaveLength(requests);
}

export function runtimeHostContract(label: string, open: typeof createBaselineSession) {
	describe(label, () => {
		beforeEach(() => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		});
		afterEach(() => {
			vi.useRealTimers();
		});
		async function start(options: BaselineOptions) {
			const run = await open(options);
			onTestFinished(() => run.close());
			return run;
		}

		it("问答：流、回执与磁盘指向同一回合和消息，不重发请求", async () => {
			const run = await start({ responses: ["answer"] });
			const outcome = await run.session.prompt(input);
			expect(outcome).toMatchObject({ status: "completed", sessionId: run.sessionId, turnId: expect.any(String) });
			expect(run.calls[0].context.messages).toMatchObject([{ role: "user", content: [{ text: input.text }] }]);
			expect(run.events.filter((e) => e.channel === "assistant")).toMatchObject(
				["start", "text_start", "text_delta", "text_end", "done"].map((type) => ({
					type,
					turnId: outcome.turnId,
					modelCallIndex: 0,
				})),
			);
			expect(run.events.filter((e) => e.type === "usage.update")).toMatchObject([usage]);
			expect(run.observations.map((o) => o.event.type)).toEqual([
				"agent.start",
				"turn.start",
				"message.start",
				"message.end",
				"message.start",
				"message.update",
				"message.update",
				"message.update",
				"message.end",
				"turn.end",
				"agent.end",
			]);
			const entries = run.session.readDocument().entries;
			expect(entries[1]).toMatchObject({
				parentId: entries[0].id,
				turnId: outcome.turnId,
				message: { role: "assistant", content: [{ text: "answer" }] },
			});
			expect(run.events.some((e) => e.type === "tool.start")).toBe(false);
			await verify(run, ["completed"], 1);
		});

		it("结构化模型失败：保留错误码、请求身份及不可重试标识，不伪装成功", async () => {
			const failure: AIErrorDetails = {
				code: "AI_PERMISSION_DENIED",
				message: "access denied",
				requestId: "provider-request-1",
				statusCode: 403,
				retryable: false,
				phase: "response",
			};
			const run = await start({
				responses: [{ ...assistant([], "error"), errorMessage: failure.message, failure }],
			});
			const outcome = await run.session.prompt(input);
			const error = {
				code: failure.code,
				message: failure.message,
				origin: "provider",
				retryable: false,
				details: { requestId: failure.requestId, statusCode: 403, phase: "response" },
			};
			expect(outcome).toMatchObject({ status: "failed", error });
			expect(run.events.filter((e) => e.type === "error" && e.channel === "assistant")).toMatchObject([
				{ failure, turnId: outcome.turnId },
			]);
			expect(run.events.filter((e) => e.type === "conversation.turn.failed")).toMatchObject([
				{ error, turnId: outcome.turnId },
			]);
			expect(run.events.some((e) => e.type === "retry.start" || e.type === "done")).toBe(false);
			expect(run.session.readMessages()).toMatchObject([
				{ role: "user" },
				{ role: "assistant", stopReason: "error", failure },
			]);
			await verify(run, ["failed"], 1);
			expect((await run.readJournal()).at(-1)).toMatchObject({ type: "turn.failed", error });
		});

		it.each([false, true])("并行工具逆序结束，消息按原顺序提交；插队后安全停止=%s", async (stop) => {
			const { slow, external, request, options } = parallelTools();
			const run = await start({ ...options, responses: stop ? [request] : [request, "answer"] });
			const fast = gate();
			run.session.subscribe((e) => {
				if (e.type === "tool.end" && e.toolCallId === "second") fast.release();
			});
			const running = run.session.prompt(input);
			let queued: string | undefined;
			try {
				await Promise.race([fast.ready, running]);
				expect(external).toEqual(["first:alpha", "second:beta"]);
				expect(run.events.filter((e) => e.type === "tool.end")).toMatchObject([
					{ toolCallId: "second", isError: false },
				]);
				expect(run.calls).toHaveLength(1);
				if (stop) {
					const { host, sessionId } = run;
					const active = host.getActiveTurnId(sessionId);
					if (!active) throw new Error("Expected an active turn");
					const receipt = await host.queuePromptIfRunning(sessionId, {
						text: "urgent",
						messageId: "urgent-id",
						streamingBehavior: "followUp",
					});
					if (receipt.status !== "queued" || !receipt.id) throw new Error("Missing queued message identity");
					queued = receipt.id;
					expect(await host.sendQueuedMessageNow(sessionId, queued)).toBe("promoted");
					expect(host.requestStopAtCheckpoint(sessionId, active)).toBe("requested");
					expect(host.getQueueState(sessionId)).toMatchObject({
						paused: false,
						stopRequestedTurnId: active,
						entries: [{ id: queued, pendingAtCheckpoint: true, displayText: "urgent" }],
					});
				}
			} finally {
				slow.release();
			}
			const outcome = await running;
			expect(run.calls[0].signal?.aborted).toBe(false);
			expect(run.events.filter((e) => e.type === "model.request.started")).toMatchObject(
				(stop ? [0] : [0, 1]).map((modelCallIndex) => ({ modelCallIndex, turnId: outcome.turnId })),
			);
			expect(run.events.filter((e) => e.type === "usage.update")).toMatchObject(stop ? [usage] : [usage, usage]);
			expect(run.session.readMessages().map((m) => m.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"toolResult",
				...(stop ? [] : ["assistant"]),
			]);
			expect(outcome.status).toBe(stop ? "cancelled" : "completed");
			expect(run.events.filter((e) => e.type === "tool.end").map((e) => e.toolCallId)).toEqual(["second", "first"]);
			expect(run.session.readMessages().filter((m) => m.role === "toolResult")).toMatchObject(results);
			if (!stop) expect(run.calls[1].context.messages.slice(-2)).toMatchObject(results);
			await verify(run, [stop ? "cancelled" : "completed"], stop ? 1 : 2);
			if (stop) {
				const restored = run.host.getQueueState(run.sessionId);
				expect(restored).toMatchObject({
					paused: true,
					entries: [{ id: queued, behavior: "followUp", displayText: "urgent" }],
				});
				expect(restored.stopRequestedTurnId).toBeUndefined();
				expect(restored.entries[0].pendingAtCheckpoint).toBeUndefined();
			}
			expect(external).toEqual(["first:alpha", "second:beta"]);
		});

		it("插件拒绝与参数校验：禁止项及无效输入不得抵达外部处理器", async () => {
			const invoked: string[] = [];
			const names = ["restricted", "permitted"];
			const run = await start({
				composition: { activation: { mode: "explicit", toolNames: names } },
				session: {
					agentPlugins: {
						toolContributions: names.map(pluginTool),
						toolPolicyContributions: [{ pluginId: "test-plugin", deny: ["restricted"] }],
					},
					invokePluginTool: async (invocation) => {
						invoked.push(invocation.trigger.toolCallId);
						return { effects: [], value: "recorded" };
					},
				},
				responses: [
					assistant(
						[
							call("restricted", "blocked", { value: "not allowed" }),
							call("permitted", "invalid", {}),
							call("permitted", "allowed", { value: "allowed" }),
						],
						"toolUse",
					),
					"handled",
				],
			});
			expect((await run.session.prompt(input)).status).toBe("completed");
			for (const { context } of run.calls) {
				const visible = context.tools?.map((tool) => tool.name);
				expect(visible).toContain("permitted");
				expect(visible).not.toContain("restricted");
			}
			const expected = [
				{ toolCallId: "blocked", isError: true, details: { code: "AGENT_TOOL_NOT_FOUND" } },
				{ toolCallId: "invalid", isError: true, details: { code: "AGENT_TOOL_INPUT_INVALID" } },
				{ toolCallId: "allowed", isError: false, details: { pluginId: "test-plugin", result: "recorded" } },
			];
			expect(run.session.readMessages().filter((m) => m.role === "toolResult")).toMatchObject(expected);
			expect(run.calls[1].context.messages.slice(-3)).toMatchObject(expected);
			await verify(run, ["completed"], 2);
			expect(invoked).toEqual(["allowed"]);
		});

		it("已披露的插件工具由 PreToolUse 按输入拒绝，只有后续获准的调用产生外部效果", async () => {
			const name = "record_value";
			const reason = "Recording private values is forbidden";
			const checks: string[] = [];
			const effects: { id: string; input: unknown }[] = [];
			const run = await start({
				composition: {
					activation: { mode: "explicit", toolNames: [name] },
					additionalHookAdapterFactories: [
						async () => ({
							id: "record-policy",
							supports: (event) => event.eventName === "PreToolUse" && event.tool.hostName === name,
							dispatch: async (event) => {
								const outcome = emptyHookDispatchOutcome();
								if (event.eventName !== "PreToolUse") return outcome;
								checks.push(event.toolUseId);
								const value = event.toolInput;
								return value !== null &&
									typeof value === "object" &&
									"value" in value &&
									value.value === "private"
									? { ...outcome, shouldBlock: true, blockReason: reason }
									: outcome;
							},
						}),
					],
				},
				session: {
					agentPlugins: { toolContributions: [pluginTool(name)] },
					invokePluginTool: async ({ trigger, input }) => {
						effects.push({ id: trigger.toolCallId, input });
						return { effects: [], value: "recorded" };
					},
				},
				responses: [
					assistant([call(name, "denied", { value: "private" })], "toolUse"),
					assistant([call(name, "approved", { value: "public" })], "toolUse"),
					"recorded public value",
				],
			});
			expect((await run.session.prompt(input)).status).toBe("completed");
			for (const { context } of run.calls) expect(context.tools?.map((tool) => tool.name)).toContain(name);
			const denied = {
				role: "toolResult",
				toolName: name,
				toolCallId: "denied",
				isError: true,
				content: [{ type: "text", text: reason }],
				details: { code: "AGENT_TOOL_EXECUTION_FAILED" },
			};
			const approved = {
				role: "toolResult",
				toolName: name,
				toolCallId: "approved",
				isError: false,
				details: { pluginId: "test-plugin", toolId: name, result: "recorded" },
			};
			expect(run.calls[1].context.messages.at(-1)).toMatchObject(denied);
			expect(run.calls[2].context.messages.at(-1)).toMatchObject(approved);
			expect(run.events.filter((event) => event.type === "tool.end")).toMatchObject([
				{ toolCallId: "denied", isError: true },
				{ toolCallId: "approved", isError: false },
			]);
			await verify(run, ["completed"], 3);
			expect(run.session.readMessages().filter((m) => m.role === "toolResult")).toMatchObject([denied, approved]);
			expect(checks).toEqual(["denied", "approved"]);
			expect(effects).toEqual([{ id: "approved", input: { value: "public" } }]);
		});

		it("压缩后编辑分支：摘要仍可用，旧回复不进入新请求，重开后可以切回", async () => {
			const summaries: string[] = [];
			const run = await start({
				responses: ["early answer", "recent answer", "old answer", "new answer"],
				composition: {
					resolveCompactionSettings: () => ({
						enabled: true,
						reserveTokens: 10,
						minFreePercent: 20,
						keepRecentTokens: 1,
					}),
					generateCompaction: async (preparation) => {
						summaries.push(preparation.firstKeptEntryId);
						return {
							summary: "saved summary",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						};
					},
				},
			});
			await run.session.prompt(input);
			await run.session.prompt({ text: "recent", messageId: "request-2" });
			const compacted = await run.session.compact();
			const boundary = run.session.readDocument().entries.find((e) => e.type === "compaction");
			expect(compacted).toMatchObject({
				summary: "saved summary",
				firstKeptEntryId: summaries[0],
				tokensBefore: 22,
			});
			expect(boundary).toMatchObject(compacted);
			await run.session.prompt({ text: "old request", messageId: "request-3" });
			const old = run.session
				.readDocument()
				.entries.find((e) => e.type === "message" && "messageId" in e && e.messageId === "request-3");
			if (!old) throw new Error("Missing old branch");
			expect(await run.session.navigateForEdit(old.id)).toMatchObject({ text: "old request", cancelled: false });
			await run.session.prompt({ text: "new request", messageId: "request-4" });
			expect(run.calls[3].context.messages).toMatchObject([
				{ content: [{ text: expect.stringContaining("saved summary") }] },
				{ role: "assistant", content: [{ text: "recent answer" }] },
				{ role: "user", content: [{ text: "new request" }] },
			]);
			expect(old.parentId).toBe(boundary?.id);
			expect(run.session.readDocument().entries).toContainEqual(
				expect.objectContaining({ messageId: "request-4", parentId: old.parentId }),
			);
			await verify(run, ["completed", "completed", "completed", "completed"], 4);
			expect(summaries).toHaveLength(1);
			await run.session.switchBranch(old.id);
			expect(run.session.readMessages().at(-1)).toMatchObject({ content: [{ text: "old answer" }] });
		});

		it("子代理终止：停止正在运行的真实子会话，历史重开不得重派", async () => {
			// 冻结协调器的合并通知定时器，让通知在父级收到 stop 回执后、结束本轮前到达。
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() });
			const child = gate();
			let serial = 0;
			const stop = async ({ sessionId, signal }: ModelCall) => {
				if (sessionId !== "child-1") {
					await child.ready;
					return assistant(
						[call("subagent_master", "stop", { description: "stop child", action: "stop", ids: ["child-1"] })],
						"toolUse",
					);
				}
				child.release();
				if (!signal) throw new Error("No child cancellation signal");
				if (!signal.aborted)
					await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				return assistant([], "aborted");
			};
			const run = await start({
				composition: {
					enableSubagents: true,
					readSubagentCatalog: () => ({ settings: defaultSubagentSettings(), plugins: [] }),
					createSubagentId: () => `child-${++serial}`,
					activation: { mode: "explicit", toolNames: ["subagent_master", "read"] },
				},
				responses: [
					assistant(
						[
							call("subagent_master", "dispatch", {
								description: "start child",
								action: "dispatch",
								tasks: [{ type: "explorer", summary: "inspect", prompt: "inspect workspace" }],
							}),
						],
						"toolUse",
					),
					stop,
					stop,
					async () => {
						await vi.advanceTimersByTimeAsync(50);
						return "stopped";
					},
					"acknowledged",
				],
			});
			const outcome = await run.session.prompt(input);
			expect(outcome.status).toBe("completed");
			const children = run.calls.filter((c) => c.sessionId === "child-1");
			expect(children).toHaveLength(1);
			expect(children[0].signal?.aborted).toBe(true);
			const childTools = children[0].context.tools?.map((tool) => tool.name);
			expect(childTools).toContain("read");
			expect(childTools).not.toContain("subagent_master");
			expect(childTools).not.toContain("write");
			const states = run.events.flatMap((event) => readCodingAgentSubagentsObservation(event) ?? []);
			expect(states.map((s) => s.status)).toEqual(["pending", "running", "interrupted"]);
			for (const state of states)
				expect(state).toMatchObject({
					id: "child-1",
					parentSessionId: run.sessionId,
					originToolCallId: "dispatch",
					resultCount: 0,
				});
			expect(run.session.readMessages().filter((m) => m.role === "toolResult")).toMatchObject([
				{ toolCallId: "dispatch", isError: false, details: [{ id: "child-1", type: "explorer" }] },
				{
					toolCallId: "stop",
					isError: false,
					details: [{ id: "child-1", status: "interrupted", already_terminal: false, result_count: 0 }],
				},
			]);
			expect(run.calls[4].context.messages.at(-1)).toMatchObject({
				content: [{ text: expect.stringContaining("status: interrupted") }],
			});
			expect(run.session.readMessages().at(-1)).toMatchObject({
				role: "assistant",
				content: [{ text: "acknowledged" }],
			});
			const beforeReopen = run.events.length;
			await verify(run, ["completed"], 5);
			const restored = run.events
				.slice(beforeReopen)
				.flatMap((event) => readCodingAgentSubagentsObservation(event) ?? []);
			const childJournal = await run.readJournal("child-1");
			expect(restored).toMatchObject([
				{
					id: "child-1",
					status: "interrupted",
					resultCount: 0,
					parentSessionId: run.sessionId,
					originToolCallId: "dispatch",
				},
			]);
			expect(childJournal).toMatchObject([
				{ type: "turn.started", sessionId: "child-1", turnId: expect.any(String) },
				{
					type: "message.appended",
					turnId: childJournal[0].turnId,
					message: { role: "user", content: [{ text: "inspect workspace" }] },
				},
				{ type: "turn.cancelled", turnId: childJournal[0].turnId },
			]);
		});
	});
}
