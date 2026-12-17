import { join } from "node:path";
import type { Context } from "@tengen/ai";
import { expect, it } from "vitest";
import { block, call, productSession } from "./product-turn.js";

function tools(request: Context) {
	return request.tools?.map((t) => t.name);
}

it("插件工具只有在成功 Entry 提交后才改变同轮 Prompt 和工具，换代只影响新 Turn", async () => {
	const run = await productSession({
		replies: [
			call("initialize_example", "init"),
			call("publish_example", "publish"),
			"complete",
			call("initialize_example", "next"),
			"next complete",
		],
		hook: (event) => (event.eventName === "UserPromptSubmit" ? { additionalContexts: ["hidden-hook"] } : undefined),
	});
	const input = {
		text: "create",
		messageId: "create-1",
		attachments: [{ kind: "file" as const, path: join(run.workspace, "resource.txt") }],
		context: [{ type: "private", content: "hidden-input", display: false, modelVisible: true }],
	};
	const result = await run.session.prompt(input);
	expect(result.status).toBe("completed");
	expect(run.requests).toHaveLength(3);
	expect(tools(run.requests[0])).toEqual(["current_time", "initialize_example"]);
	expect(tools(run.requests[1])).toContain("publish_example");
	expect(run.requests[0].systemPrompt).not.toContain("approved-effect");
	expect(run.requests[1].systemPrompt).toContain("approved-effect");
	expect(run.requests[1].messages.at(-1)).toMatchObject({
		role: "toolResult",
		isError: false,
		content: [{ type: "text", text: "ready" }],
		details: { cards: [{ type: "example", id: "card" }] },
	});
	for (const frame of run.requests) {
		expect(frame.systemPrompt).toContain("instructions-a");
		expect(JSON.stringify(frame.messages)).toContain("hidden-hook");
		expect(JSON.stringify(frame.messages)).toContain("hidden-input");
		expect(JSON.stringify(frame.messages)).toContain("resource.txt");
	}
	expect(await run.session.prompt(input)).toEqual(result);
	expect((await run.session.prompt({ text: "another", messageId: "create-2" })).status).toBe("completed");
	expect(run.requests[3].systemPrompt).toContain("instructions-b");
	expect(run.requests[3].systemPrompt).not.toContain("approved-effect");
	expect(tools(run.requests[3])).toEqual(["current_time", "initialize_example"]);
	expect(run.calls.map((c) => c.handler)).toEqual([
		"initialize_example-a",
		"publish_example-a",
		"initialize_example-b",
	]);
	expect(run.trace.filter((e) => e.startsWith("instructions-"))).toEqual(["instructions-a", "instructions-b"]);
	expect(run.trace.filter((e) => e.endsWith(`:${result.turnId}`))).toEqual([
		`acquire:${result.turnId}`,
		`release:${result.turnId}`,
	]);
	const history = run.session.readHistory();
	expect(JSON.stringify(history)).not.toContain("hidden-");
	await run.close();
	expect(await run.readOffline(run.sessionPath)).toEqual(history);
});

it.each([true, false])("受管插件只按原贡献授权并执行 Hook 最终参数：%s", async (allowed) => {
	const issued: unknown[] = [];
	const run = await productSession({
		replies: [call("initialize_example", "task"), "done"],
		hook: (event) => (event.eventName === "PreToolUse" ? { updatedToolInput: { value: "approved" } } : undefined),
		authorize: async ({ input }) =>
			allowed || (typeof input === "object" && input !== null && "value" in input && input.value !== "approved"),
		operations: {
			subject: "user",
			tools: [
				{
					name: "initialize_example",
					target: "job-v1",
					description: "job",
					parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
					plugin: { pluginId: "example", toolId: "initialize_example", activationId: "a" },
				},
			],
			async start(key, input) {
				issued.push(input);
				return { operationId: key.operationId, status: "succeeded", output: "issued" };
			},
			async get() {
				throw new Error("Unexpected lookup");
			},
			async cancel() {
				throw new Error("Unexpected cancellation");
			},
		},
	});
	await run.session.prompt({ text: "issue" });
	expect(issued).toEqual(allowed ? [{ value: "approved" }] : []);
	expect(run.trace).toContain(allowed ? "PostToolUse" : "PostToolUseFailure");
	expect(run.calls).toHaveLength(0);
	expect(run.requests[1].messages.at(-1)).toMatchObject({ role: "toolResult", isError: !allowed });
});

it.each(["invalid", "converted", "terminal", "parked"])(
	"受管文本作业核对原 Schema，最终回执只通过一次 PostToolUse：%s",
	async (mode) => {
		const results: unknown[] = [];
		let starts = 0;
		const run = await productSession({
			replies: [
				call("initialize_example", "task", mode === "invalid" ? {} : { value: mode === "converted" ? 1 : "ok" }),
				"done",
			],
			authorize: async ({ input }) =>
				!(input && typeof input === "object" && "value" in input && input.value === "1"),
			hook(event) {
				if (event.eventName === "PostToolUse") {
					results.push(event.toolResponse);
					return { feedbackMessage: "redacted" };
				}
			},
			operations: {
				subject: "user",
				tools: [
					{
						name: "initialize_example",
						target: "job-v1",
						description: "job",
						parameters: { type: "object" },
						plugin: { pluginId: "example", toolId: "initialize_example", activationId: "a" },
					},
				],
				async start({ operationId }) {
					starts++;
					return mode === "parked"
						? { operationId, status: "running" }
						: { operationId, status: "succeeded", output: "private" };
				},
				async wait() {},
				async get({ operationId }) {
					return { operationId, status: "succeeded", output: "private" };
				},
				async cancel() {
					throw new Error("Unexpected cancellation");
				},
			},
		});
		await run.session.prompt({ text: "job" });
		const accepted = mode === "terminal" || mode === "parked";
		expect(starts).toBe(Number(accepted));
		if (accepted) {
			expect(results).toMatchObject([{ content: [{ type: "text", text: "private" }] }]);
			expect(run.requests[1].messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "redacted" }] });
			expect(JSON.stringify(run.session.readHistory())).not.toContain("private");
		}
	},
);

it("工具提交后安全停止并重开，显式继续重建原效果，不重调插件或污染下一轮", async () => {
	const run = await productSession({
		fixedGeneration: true,
		replies: [call("initialize_example", "init"), "resume", "fresh"],
	});
	let owner = "";
	run.session.subscribe((event) => {
		if (event.type === "conversation.turn.started") owner = event.turnId;
		if (event.type === "tool.end") run.host.requestStopAtCheckpoint(run.sessionId, owner);
	});
	expect((await run.session.prompt({ text: "create" })).status).toBe("cancelled");
	const { host, session } = await run.reopen();
	expect(run.requests).toHaveLength(1);
	await host.continue(run.sessionId);
	expect(run.requests[1].systemPrompt).toContain("approved-effect");
	expect(tools(run.requests[1])).toContain("publish_example");
	expect(run.calls).toHaveLength(1);
	expect(run.trace.filter((e) => e === "instructions-a")).toHaveLength(1);
	expect(JSON.stringify(session.readHistory())).not.toContain("approved-effect");
	await session.prompt({ text: "fresh" });
	expect(run.requests[2].systemPrompt).not.toContain("approved-effect");
});

it("真实 before_agent_start 在 Provider 之后仅执行一次，隐藏上下文不覆盖工具结果顺序", async () => {
	const run = await productSession({ beforeStart: true, replies: [call("initialize_example", "init"), "done"] });
	const result = await run.session.prompt({
		text: "example",
		metadata: {
			pluginPromptContexts: [
				{ pluginId: "example", schema: "fixture", version: 1, payload: { id: "hidden-reference" } },
			],
		},
	});
	expect(result.status).toBe("completed");
	expect(run.requests).toHaveLength(2);
	for (const frame of run.requests) {
		expect(JSON.stringify(frame.messages)).toContain("hidden-reference");
		expect(JSON.stringify(frame.messages)).toContain("extension-hidden-1:true");
	}
	expect(run.requests[1].messages.at(-1)?.role).toBe("toolResult");
	expect(JSON.stringify(run.session.readHistory())).not.toContain("hidden-");
});

it("无返回值的合法插件工具仍可提交效果，详情不含无法序列化的 undefined", async () => {
	const run = await productSession({
		replies: [call("initialize_example", "init"), "done"],
		invoke: async () => ({ value: undefined, effects: [block("approved")] }),
	});
	expect((await run.session.prompt({ text: "prepare" })).status).toBe("completed");
	expect(run.requests[1].messages.at(-1)).toMatchObject({
		role: "toolResult",
		isError: false,
		details: { pluginId: "example", toolId: "initialize_example" },
	});
	expect(run.requests[0].systemPrompt).not.toMatch(/^approved$/m);
	expect(run.requests[1].systemPrompt).toMatch(/^approved$/m);
});

it("tool_search 在下一帧物化已绑定的插件工具，搜索不执行外部动作", async () => {
	const run = await productSession({
		progressive: true,
		replies: [
			call("tool_search", "search", { query: "select:initialize_example,publish_example" }),
			call("initialize_example", "init"),
			call("publish_example", "publish"),
			"done",
		],
	});
	const result = await run.session.prompt({ text: "discover" });
	expect(result.status).toBe("completed");
	expect(tools(run.requests[0])).toEqual(["current_time", "tool_search"]);
	expect(tools(run.requests[1])).toContain("initialize_example");
	expect(tools(run.requests[1])).not.toContain("publish_example");
	expect(tools(run.requests[2])).toContain("publish_example");
	expect(run.calls.map((c) => c.handler)).toEqual(["initialize_example-a", "publish_example-a"]);
});

it("同一自然停止点先处理锁定 Todo，再按插件键去重，最后才执行 Stop Hook", async () => {
	const continuations: string[] = [];
	const run = await productSession({
		lockedTodo: true,
		replies: ["answer", "reviewed", "continued", "followed up"],
		onRequest(n, todo) {
			if (n === 2) {
				todo.update(1, "in_progress");
				todo.update(1, "done");
			}
		},
		continuation: async ({ handlerId }) => {
			continuations.push(handlerId);
			return { value: { text: "plugin-follow-up", idempotencyKey: "once" }, effects: [] };
		},
	});
	expect((await run.session.prompt({ text: "review" })).status).toBe("completed");
	expect(run.requests).toHaveLength(3);
	expect(JSON.stringify(run.requests[1].messages.at(-1))).toContain("[ephemeral:todo]");
	expect(JSON.stringify(run.requests[2].messages.at(-1))).toContain("plugin-follow-up");
	expect(run.trace.filter((e) => e === "Stop")).toHaveLength(1);
	expect((await run.session.prompt({ text: "follow up" })).status).toBe("completed");
	expect(run.requests).toHaveLength(4);
	expect(continuations).toEqual(["resume-a", "resume-a", "resume-b"]);
});

it.each(["throw", "invalid", "invalid-effect", "timeout", "post-block"])(
	"%s 的 handler 不提交同轮效果",
	async (failure) => {
		const run = await productSession({
			replies: [call("initialize_example", "init"), "done"],
			timeoutMs: failure === "timeout" ? 10 : undefined,
			hook: (event) =>
				failure === "post-block" && event.eventName === "PostToolUse"
					? { shouldBlock: true, blockReason: "blocked" }
					: undefined,
			invoke: async (_call, signal) => {
				if (failure === "throw") throw new Error("private handler failure");
				if (failure === "timeout")
					await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
				const response = { value: "ok", effects: [block("should-not-commit")] };
				if (failure === "invalid-effect") response.effects.push(block("instructions-a"));
				return failure === "invalid" ? { ...response, unsupported: true } : response;
			},
		});
		expect((await run.session.prompt({ text: "try" })).status).toBe("completed");
		expect(run.calls).toHaveLength(1);
		expect(run.requests[1].messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
		expect(run.requests[1].systemPrompt).not.toContain("should-not-commit");
		expect(JSON.stringify(run.session.readHistory())).not.toContain("private handler failure");
	},
);

it.each(["ok", "blocked", "invalid", "denied", "policy-error"])(
	"PreToolUse 改参后按最终值校验和授权：%s",
	async (outcome) => {
		const authorized: unknown[] = [];
		const hookErrors: string[] = [];
		const run = await productSession({
			replies: [call("initialize_example", "init"), "done"],
			hook: (event) => {
				if (event.eventName === "PostToolUseFailure") hookErrors.push(event.error);
				if (event.eventName !== "PreToolUse") return;
				return outcome === "blocked"
					? { shouldBlock: true, blockReason: "blocked" }
					: { updatedToolInput: outcome === "invalid" ? { wrong: "x" } : { value: "rewritten" } };
			},
			authorize: async ({ input }) => {
				authorized.push(input);
				if (authorized.length === 1) return true;
				if (outcome === "policy-error") throw new Error("private policy failure");
				return outcome !== "denied";
			},
		});
		expect((await run.session.prompt({ text: "try" })).status).toBe("completed");
		expect(run.trace).toContain("PreToolUse");
		expect(run.requests[1].messages.at(-1)).toMatchObject({ role: "toolResult", isError: outcome !== "ok" });
		expect(authorized).toEqual(
			outcome === "blocked" || outcome === "invalid"
				? [{ value: "original" }]
				: [{ value: "original" }, { value: "rewritten" }],
		);
		expect(run.calls).toEqual(
			outcome === "ok" ? [{ handler: "initialize_example-a", input: { value: "rewritten" } }] : [],
		);
		if (outcome === "policy-error") expect(hookErrors).toEqual(["Tool authorization failed after input change"]);
		if (outcome === "denied") expect(hookErrors).toEqual(["Tool authorization denied after input change"]);
		if (outcome === "invalid") expect(hookErrors).toEqual(["Invalid tool input after input change"]);
		expect(JSON.stringify(run.session.readHistory())).not.toContain("private policy failure");
	},
);
