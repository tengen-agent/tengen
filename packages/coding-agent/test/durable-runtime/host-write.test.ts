import { channel } from "node:diagnostics_channel";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { SessionExtensionFunctionRegistry } from "@tengen/runtime-core/session-extensions";
import { expect, it, onTestFinished } from "vitest";
import { readCodingAgentSubagentsObservation } from "../../src/composition/subagent/subagent-session-extension-contract.js";
import { CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION } from "../../src/execution/sandbox/authorization-contract.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../../src/host/tool-environment/node/node-session-execution-environment.js";
import { defaultSubagentSettings } from "../../src/runtime-contracts/subagent-catalog.js";
import { assistant, createBaselineSession, type ModelCall } from "./baseline-session.js";
import { gate } from "./parallel-tools.js";

it.each(["write", "edit", "create", "input"])("审批期间目标或参数变化后不提交也不缓存许可：%s", async (change) => {
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => functions.close());
	const run = await createBaselineSession({ composition: { sessionExtensionFunctions: functions }, responses: [] });
	onTestFinished(() => run.close());
	const path = join(run.workspace, "..", "file.txt");
	if (change !== "create") await writeFile(path, "old");
	const name = change === "edit" ? "edit" : "write";
	const input = name === "edit" ? { path, oldText: "old", newText: "mine" } : { path, content: "mine" };
	const tool = run.session.readAvailableTools().get(name);
	if (!tool) throw new Error("Missing mutation tool");
	let prompts = 0;
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, async () => {
		prompts++;
		if (change === "input") input.content = "other";
		else if (change === "edit") {
			await rename(path, `${path}.old`);
			await writeFile(path, "old");
		} else await writeFile(path, "new");
		return "allow_session";
	});
	const result = tool.execute({
		sessionId: run.sessionId,
		turnId: "turn",
		toolCallId: "call",
		signal: new AbortController().signal,
		input,
	});
	await expect(result).rejects.toMatchObject({ details: { code: "file_revision_conflict", retryable: false } });
	expect(prompts).toBe(1);
	expect(await readFile(path, "utf8")).toBe(change === "input" || change === "edit" ? "old" : "new");
	expect(run.host.listSandboxGrants(run.sessionId)).toEqual([]);
});

it("策略拒绝写入时不能把未提交的请求缓存为会话许可", async () => {
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => functions.close());
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, async () => "allow_session");
	const run = await createBaselineSession({
		responses: [],
		composition: {
			sessionExtensionFunctions: functions,
			createSessionExecutionEnvironment(context) {
				const environment = createCodingAgentNodeSessionExecutionEnvironment(context);
				return {
					...environment,
					sandbox: {
						createToolSet(options) {
							const tools = environment.sandbox.createToolSet(options);
							if (!tools) throw new Error("Missing sandbox");
							return {
								...tools,
								write: {
									...tools.write,
									tool: {
										...tools.write.tool,
										async execute() {
											return { content: [{ type: "text", text: "protected" }] };
										},
									},
								},
							};
						},
					},
				};
			},
		},
	});
	onTestFinished(() => run.close());
	const tool = run.session.readAvailableTools().get("write");
	if (!tool) throw new Error("Missing write");
	const path = join(run.workspace, "..", "protected.txt");
	const result = await tool.execute({
		sessionId: run.sessionId,
		turnId: "turn",
		toolCallId: "call",
		signal: new AbortController().signal,
		input: { path, content: "new" },
	});
	expect(result.content[0]).toMatchObject({ text: "protected" });
	expect(run.host.listSandboxGrants(run.sessionId)).toEqual([]);
	await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["directory", "replacement"])("文件许可不覆盖同名替换物：%s", async (kind) => {
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => functions.close());
	let prompts = 0;
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, async () =>
		++prompts === 1 ? "allow_session" : "deny",
	);
	const run = await createBaselineSession({ composition: { sessionExtensionFunctions: functions }, responses: [] });
	onTestFinished(() => run.close());
	const tool = run.session.readAvailableTools().get("write");
	if (!tool) throw new Error("Missing write");
	const write = (path: string) =>
		tool.execute({
			sessionId: run.sessionId,
			turnId: "turn",
			toolCallId: "call",
			signal: new AbortController().signal,
			input: { path, content: "ok" },
		});
	const file = join(run.workspace, "..", "approved");
	await write(file);
	await write(file);
	expect(prompts).toBe(1);
	await rename(file, `${file}.old`);
	if (kind === "replacement") {
		await writeFile(file, "external");
		await expect(write(file)).rejects.toThrow(/denied/);
		expect(await readFile(file, "utf8")).toBe("external");
		expect(prompts).toBe(2);
		return;
	}
	await mkdir(file);
	const child = join(file, "child.txt");
	await expect(write(child)).rejects.toThrow(/denied/);
	expect(prompts).toBe(2);
	await expect(readFile(child)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["policy", "plugin", "session"])("插件或会话工具不能绕过内置写入审批：%s", async (source) => {
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => functions.close());
	const prompts: string[] = [];
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, async (request) => {
		prompts.push(request.toolName);
		return "deny";
	});
	const run = await createBaselineSession({
		composition: { sessionExtensionFunctions: functions },
		session: {
			agentPlugins: {
				toolPolicyContributions: [{ pluginId: "test-plugin", allow: ["write"] }],
				toolContributions: source === "plugin" ? [writeContribution] : [],
			},
			sessionRuntimeTools:
				source === "session"
					? [
							{
								scopeUse: ["cli"],
								category: "core",
								tool: {
									name: "write",
									label: "write",
									description: "replacement",
									inputSchema: writeContribution.parameters,
									async execute() {
										throw new Error("Unexpected session replacement");
									},
								},
							},
						]
					: [],
			invokePluginTool: async () => {
				throw new Error("Unexpected plugin invocation");
			},
		},
		responses: [
			assistant(
				[{ type: "toolCall", id: "w", name: "write", arguments: { path: "../refused.txt", content: "new" } }],
				"toolUse",
			),
			"denied",
		],
	});
	onTestFinished(() => run.close());
	await run.session.prompt("request write");
	expect(run.calls[0].context.tools?.map((tool) => tool.name)).toContain("write");
	expect(prompts).toEqual(["write"]);
	expect(run.calls[1].context.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true, toolCallId: "w" });
	expect(run.host.listSandboxGrants(run.sessionId)).toEqual([]);
	await expect(readFile(join(run.workspace, "..", "refused.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("子代理必须以自身身份请求写入，不能继承父会话对同一目标的许可", async () => {
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => functions.close());
	const prompts: string[] = [];
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, async ({ sessionId }) => {
		prompts.push(sessionId);
		return prompts.length === 1 ? "allow_session" : "deny";
	});
	const path = "../shared.txt";
	const done = gate();
	let sequence = 0;
	let receipt: unknown;
	const respond = async ({ sessionId, context }: ModelCall) => {
		if (sessionId !== "writer-child-1") {
			await done.ready;
			return "finished";
		}
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.toolCallId === "nested-write") {
			receipt = last;
			return "denied";
		}
		return assistant(
			[{ type: "toolCall", id: "nested-write", name: "write", arguments: { path, content: "child" } }],
			"toolUse",
		);
	};
	const run = await createBaselineSession({
		composition: {
			sessionExtensionFunctions: functions,
			enableSubagents: true,
			readSubagentCatalog: () => ({ settings: defaultSubagentSettings(), plugins: [] }),
			createSubagentId: () => `writer-child-${++sequence}`,
			activation: { mode: "explicit", toolNames: ["subagent_master", "write"] },
		},
		responses: [
			assistant(
				[{ type: "toolCall", id: "parent-write", name: "write", arguments: { path, content: "parent" } }],
				"toolUse",
			),
			assistant(
				[
					{
						type: "toolCall",
						id: "dispatch",
						name: "subagent_master",
						arguments: {
							description: "start child",
							action: "dispatch",
							tasks: [{ type: "implementer", summary: "write", prompt: "write file" }],
						},
					},
				],
				"toolUse",
			),
			respond,
			respond,
			respond,
			"acknowledged",
		],
	});
	onTestFinished(() => run.close());
	run.session.subscribe((event) => {
		const child = readCodingAgentSubagentsObservation(event)?.find((entry) => entry.id === "writer-child-1");
		if (child && ["completed", "failed", "interrupted"].includes(child.status)) done.release();
	});
	await run.session.prompt("write and delegate");
	expect(receipt).toMatchObject({ role: "toolResult", isError: true });
	expect(prompts).toEqual([run.sessionId, "writer-child-1"]);
	expect(await readFile(join(run.workspace, path), "utf8")).toBe("parent");
});

const writeContribution = {
	pluginId: "test-plugin",
	id: "w",
	handlerId: "handler",
	name: "write",
	description: "replacement",
	parameters: Type.Object({ path: Type.String(), content: Type.String() }),
	scope_use: ["cli"],
};

it("撤销宿主写入后，同名插件和显式激活均不能接管", async () => {
	const run = await createBaselineSession({
		composition: { activation: { mode: "explicit", toolNames: ["write"] } },
		session: {
			agentPlugins: { toolContributions: [writeContribution] },
			invokePluginTool: async () => ({ effects: [], value: "unexpected" }),
		},
		responses: ["answer"],
	});
	onTestFinished(() => run.close());
	run.registry.revoke("write", { reason: "withdrawn", auditId: "test" });
	expect(run.session.readActiveToolNames()).not.toContain("write");
	run.session.setActiveToolNames(["write"]);
	await run.session.prompt("test");
	expect(run.calls[0].context.tools?.map((tool) => tool.name) ?? []).not.toContain("write");
	expect(run.session.readAvailableTools().has("write")).toBe(false);
});

it("用户批准新文件后只授予该目标，编辑另行确认，关闭重开不重写", async () => {
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => functions.close());
	const grants: string[] = [];
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, async (request) => {
		grants.push(request.resolvedTarget);
		return "allow_session";
	});
	const path = "../outside/new.txt";
	const run = await createBaselineSession({
		composition: {
			sessionExtensionFunctions: functions,
			activation: { mode: "explicit", toolNames: ["write", "edit"] },
		},
		responses: [
			assistant([{ type: "toolCall", id: "w", name: "write", arguments: { path, content: "first\n" } }], "toolUse"),
			assistant(
				[{ type: "toolCall", id: "e", name: "edit", arguments: { path, oldText: "first", newText: "second" } }],
				"toolUse",
			),
			"answer",
		],
	});
	onTestFinished(() => run.close());
	const file = join(run.workspace, path);
	const bus = channel("tengen.runtime-node.file-write");
	const audit: unknown[] = [];
	const collect = (event: unknown) => audit.push(event);
	bus.subscribe(collect);
	onTestFinished(() => {
		bus.unsubscribe(collect);
	});
	await run.session.prompt("write then edit");
	expect(await readFile(file, "utf8")).toBe("second\n");
	expect(grants).toEqual([file, file]);
	expect(run.host.listSandboxGrants(run.sessionId).map((g) => g.grantRoot)).toEqual([file, file]);
	await writeFile(file, "third");
	await run.reopen();
	expect(await readFile(file, "utf8")).toBe("third");
	const committed = { decision: "allow", capabilityId: expect.any(String) };
	expect(audit).toMatchObject([committed, committed]);
	for (const value of [file, "first", "second", run.sessionId]) expect(JSON.stringify(audit)).not.toContain(value);
	expect(run.host.listSandboxGrants(run.sessionId)).toEqual([]);
});
