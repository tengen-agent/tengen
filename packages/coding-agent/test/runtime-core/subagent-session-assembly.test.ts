import { win32 } from "node:path";
import { Type } from "@sinclair/typebox";
import type { Api, Message, Model } from "@tengen/ai";
import type { EcosystemHookRuntime } from "@tengen/ecosystem-adapter";
import { emptyHookDispatchOutcome } from "@tengen/ecosystem-adapter";
import {
	createRuntimeObservationPublisher,
	type RuntimeCustomEntryInput,
	type RuntimeObservationRecord,
	type RuntimeResourceContext,
	type RuntimeSession,
} from "@tengen/runtime-core";
import type { SessionContextRecord } from "@tengen/runtime-core/kernel";
import type { McpRuntimeToolView } from "@tengen/runtime-mcp";
import { SubagentTypeRegistry } from "@tengen/runtime-subagents";
import { describe, expect, it, vi } from "vitest";
import type { CodingAgentSubagentProfile } from "../../src/composition/subagent/runtime.js";
import {
	type CodingAgentSubagentChildCompositionRequest,
	type CodingAgentSubagentChildFactory,
	type CodingAgentSubagentChildSessionOptions,
	createCodingAgentSubagentSessionAssembly,
} from "../../src/composition/subagent/session-assembly.js";
import { CODING_AGENT_SUBAGENTS_OBSERVATION } from "../../src/composition/subagent/subagent-session-extension-contract.js";
import type { CodingAgentRuntimeToolRegistration } from "../../src/runtime-contracts/index.js";
import { defaultSubagentSettings } from "../../src/runtime-contracts/subagent-catalog.js";
import { CODING_AGENT_SUBAGENT_ISSUE_OBSERVATION } from "../../src/runtime-contracts/subagent-observability.js";

describe("Coding Agent Subagent session assembly", () => {
	it("受管任务的首条消息仅含正文，同职责的写入范围相互隔离且重启续做仍有效", async () => {
		const entries: RuntimeCustomEntryInput[] = [];
		const { runtime, call, children } = await startManaged(entries);
		await call({
			action: "dispatch",
			tasks: [
				{ type: "implementer", summary: "前端", prompt: "修改按钮", scope: "App\\UI/" },
				{ type: "implementer", summary: "后端", prompt: "修改入口", scope: "Server/A&B" },
			],
		});
		await vi.waitFor(() => expect(runtime.list().map((s) => s.status)).toEqual(["completed", "completed"]));
		const [a, b] = runtime.list();
		await runtime.dispose();
		expect(children.get(a.id)?.prompts).toEqual(["修改按钮"]);
		expect(children.get(b.id)?.prompts).toEqual(["修改入口"]);
		expect(a.task).toBe("修改按钮");
		const first = children.get(a.id)?.context;
		expect(first).toContain(a.id);
		expect(first).toContain("implementer");
		expect(first).toContain("App/UI");
		expect(first).not.toContain("Server");
		expect(first).not.toContain("修改按钮");
		expect(children.get(b.id)?.context).toContain("Server/A\\u0026B");
		expect(children.get(b.id)?.context).not.toContain("App/UI");

		const reopened = await startManaged(entries);
		await reopened.call({ action: "append", id: a.id, prompt: "继续修改" });
		await vi.waitFor(() => expect(reopened.children.get(a.id)?.prompts).toEqual(["继续修改"]));
		expect(reopened.children.get(a.id)?.context).toBe(first);
		await reopened.runtime.dispose();
	});

	it("单派拒绝不安全的范围，并行写入仍按规范化路径检查重叠", async () => {
		const { runtime, call, children } = await startManaged([]);
		const task = { type: "implementer", summary: "实现", prompt: "实现变更" };
		try {
			for (const scope of ["", "../src", "C:/app", "src/..", "src/*", "src\nignore", "app\u2028test", "src/．．"]) {
				await expect(call({ action: "dispatch", tasks: [{ ...task, scope }] })).rejects.toThrow("scope");
			}
			await expect(
				call({
					action: "dispatch",
					tasks: [
						{ ...task, scope: "App" },
						{ ...task, scope: "app\\UI" },
					],
				}),
			).rejects.toThrow("Overlapping");
			await expect(call({ action: "dispatch", tasks: [task, { ...task, scope: "App" }] })).rejects.toThrow("scope");
			expect(children.size).toBe(0);
			expect(runtime.list()).toEqual([]);
		} finally {
			await runtime.dispose();
		}
	});

	it("does not assemble the capability when it is disabled", () => {
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			enabled: false,
		});

		expect(runtime).toBeUndefined();
	});

	it("owns child policy, hook mapping, notifications, observations and cleanup", async () => {
		const compositionRequests: CodingAgentSubagentChildCompositionRequest[] = [];
		const childSessionOptions: unknown[] = [];
		const promptInputs: string[] = [];
		const hookCalls: string[] = [];
		const contexts: SessionContextRecord[] = [];
		const observations: unknown[] = [];
		let childCompositionDisposals = 0;
		const parentSessionPath = win32.join("C:\\conversations", "parent.conversation.jsonl");
		const inheritedMcpView = {
			tools: [{ tool: { name: "mcp_parent_search" } }],
		} as unknown as McpRuntimeToolView;
		const hookRuntime = {
			async runSubagentStart(_context, turnId) {
				hookCalls.push(turnId);
				return { ...emptyHookDispatchOutcome(), additionalContexts: ["hook context"] };
			},
			async runSubagentStop(context) {
				hookCalls.push(context.turnId);
				return emptyHookDispatchOutcome();
			},
			async recordAdditionalContexts() {},
		} satisfies Pick<EcosystemHookRuntime, "recordAdditionalContexts" | "runSubagentStart" | "runSubagentStop">;
		const resourceContext = {
			async deliverAsyncContext(records) {
				contexts.push(...records);
			},
			async reportObservation(observation) {
				observations.push(observation);
			},
		} satisfies Pick<RuntimeResourceContext, "deliverAsyncContext" | "reportObservation">;
		const runtime = createCodingAgentSubagentSessionAssembly({
			enabled: true,
			cwd: "C:\\workspace",
			scenario: "cli",
			readParentSessionId: () => "parent",
			readParentSessionPath: () => parentSessionPath,
			readParentMessages: async () => [],
			readModel: () => MODEL,
			readThinkingLevel: () => "off",
			readInheritedMcpView: async () => inheritedMcpView,
			readExecutionMode: () => "sandbox",
			readParentToolActivation: () => ({ mode: "explicit", toolNames: ["read", "write"] }),
			createChildComposition: async (request) => {
				compositionRequests.push(request);
				return {
					createSession: async (options) => {
						childSessionOptions.push(options);
						return childSession(options.sessionId, promptInputs);
					},
					resumeSession: async (options) => childSession(options.sessionId, promptInputs),
					appendSessionContext() {},
					async deliverSessionContext() {},
					async dispose() {
						childCompositionDisposals += 1;
					},
				};
			},
			assessChildSessionPath: async () => "valid",
			hookRuntime,
			resourceContext,
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");

		await spawnTool.execute({
			sessionId: "parent",
			turnId: "turn-1",
			toolCallId: "spawn-1",
			signal: new AbortController().signal,
			input: {
				description: "Inspect repository",
				task_name: "inspect_repo",
				message: "Inspect the repository.",
				agent_type: "general",
			},
		});
		await vi.waitFor(() => {
			expect(runtime.list()[0]?.status).toBe("completed");
		});

		expect(compositionRequests).toHaveLength(1);
		expect(compositionRequests[0]).toMatchObject({
			conversationDir: win32.join(win32.dirname(parentSessionPath), ".subagents", "parent"),
			cwd: "C:\\workspace",
			initialModel: MODEL,
			initialThinkingLevel: "off",
			activation: {
				mode: "explicit",
				toolNames: expect.arrayContaining(["read", "write", "todo", "mcp_parent_search", "report_to_parent"]),
			},
			inheritedMcpView,
		});
		expect(childSessionOptions[0]).toMatchObject({
			executionMode: "sandbox",
			cwd: "C:\\workspace",
			parentSessionPath,
		});
		expect(hookCalls).toEqual([
			expect.stringMatching(/^parent:subagent-start:/),
			expect.stringMatching(/^parent:subagent-stop:.+:0$/),
		]);
		expect(promptInputs[0]).toContain("<subagent_task>");
		expect(promptInputs[0]).toContain("hook context");
		expect(observations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "session.extension",
					extensionId: CODING_AGENT_SUBAGENTS_OBSERVATION.extensionId,
					event: CODING_AGENT_SUBAGENTS_OBSERVATION.event,
					source: "tool",
				}),
			]),
		);
		await vi.waitFor(() => {
			expect(contexts).toEqual(expect.arrayContaining([expect.objectContaining({ type: "subagent-notification" })]));
		});

		await runtime.dispose();
		expect(childCompositionDisposals).toBe(1);
	});

	it("disposes the child composition once when child Session creation fails", async () => {
		const dispose = vi.fn(async () => {});
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			createChildComposition: async () => ({
				createSession: async () => {
					throw new Error("child creation failed");
				},
				resumeSession: async () => {
					throw new Error("child resume failed");
				},
				appendSessionContext() {},
				async deliverSessionContext() {},
				dispose,
			}),
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");

		await expect(
			spawnTool.execute({
				sessionId: "parent",
				turnId: "turn-failed",
				toolCallId: "spawn-failed",
				signal: new AbortController().signal,
				input: {
					description: "Fail child creation",
					task_name: "fail_child",
					message: "Fail while opening the child Session.",
					agent_type: "general",
				},
			}),
		).rejects.toThrow("child creation failed");
		await vi.waitFor(() => {
			expect(runtime.list()[0]?.status).toBe("failed");
		});
		expect(dispose).toHaveBeenCalledOnce();

		await runtime.dispose();
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("reports asynchronous delivery failures through the safe observation publisher", async () => {
		const records: RuntimeObservationRecord[] = [];
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			observationPublisher: createRuntimeObservationPublisher({
				port: {
					record: (record) => {
						records.push(record);
					},
				},
			}),
			resourceContext: {
				async deliverAsyncContext() {
					throw new Error("secret notification content");
				},
				async reportObservation() {},
			},
			createChildFactory: () => ({ create: async () => completedChild("child-1") }),
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");

		await spawnTool.execute({
			sessionId: "parent",
			turnId: "turn-1",
			toolCallId: "spawn-1",
			signal: new AbortController().signal,
			input: { task_name: "observe_failure", message: "Run.", agent_type: "general" },
		});
		await vi.waitFor(() =>
			expect(records).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						token: CODING_AGENT_SUBAGENT_ISSUE_OBSERVATION,
						payload: {
							operation: "notification-delivery",
							failure: { category: "error", errorName: "Error" },
						},
					}),
				]),
			),
		);
		expect(JSON.stringify(records)).not.toContain("secret notification content");
		await runtime.dispose();
	});

	it("returns report_to_parent without waiting for the busy parent to consume the report", async () => {
		const records: RuntimeObservationRecord[] = [];
		const delivered: SessionContextRecord[] = [];
		let rejectDelivery: ((error: Error) => void) | undefined;
		const reportTools: CodingAgentRuntimeToolRegistration[] = [];
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			observationPublisher: createRuntimeObservationPublisher({
				port: {
					record: (record) => {
						records.push(record);
					},
				},
			}),
			resourceContext: {
				// 父会话正阻塞在 wait_agent：续跑要等它的当前 Turn 结束才会被消费。
				deliverAsyncContext(context) {
					delivered.push(...context);
					return new Promise<void>((_resolve, reject) => {
						rejectDelivery = reject;
					});
				},
				async reportObservation() {},
			},
			createChildComposition: async () => ({
				createSession: async (options) => {
					reportTools.push(...(options.sessionRuntimeTools ?? []));
					return childSession(options.sessionId, []);
				},
				resumeSession: async (options) => childSession(options.sessionId, []),
				appendSessionContext() {},
				async deliverSessionContext() {},
				async dispose() {},
			}),
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");
		await spawnTool.execute({
			sessionId: "parent",
			turnId: "turn-1",
			toolCallId: "spawn-1",
			signal: new AbortController().signal,
			input: { task_name: "report_progress", message: "Report progress.", agent_type: "general" },
		});
		const reportTool = reportTools.find(({ tool }) => tool.name === "report_to_parent")?.tool;
		if (!reportTool) throw new Error("Expected report_to_parent tool");

		const result = await Promise.race([
			reportTool.execute({
				sessionId: "child",
				turnId: "child-turn",
				toolCallId: "report-1",
				signal: new AbortController().signal,
				input: { status: "progress", summary: "halfway" },
			}),
			new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 50)),
		]);

		expect(result).not.toBe("blocked");
		expect(delivered).toEqual([expect.objectContaining({ type: "subagent-report" })]);
		rejectDelivery?.(new Error("secret report content"));
		await vi.waitFor(() =>
			expect(records).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						token: CODING_AGENT_SUBAGENT_ISSUE_OBSERVATION,
						payload: { operation: "report-delivery", failure: { category: "error", errorName: "Error" } },
					}),
				]),
			),
		);
		expect(JSON.stringify(records)).not.toContain("secret report content");
		await runtime.dispose();
	});

	it("reads the live parent MCP view at every child creation boundary", async () => {
		const firstView = { tools: [{ tool: { name: "mcp_first" } }] } as unknown as McpRuntimeToolView;
		const secondView = { tools: [{ tool: { name: "mcp_second" } }] } as unknown as McpRuntimeToolView;
		let currentView = firstView;
		const received: McpRuntimeToolView[] = [];
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			readInheritedMcpView: async () => currentView,
			createChildComposition: async (request) => {
				if (request.inheritedMcpView) received.push(request.inheritedMcpView);
				return {
					createSession: async (options) => childSession(options.sessionId, []),
					resumeSession: async (options) => childSession(options.sessionId, []),
					appendSessionContext() {},
					async deliverSessionContext() {},
					async dispose() {},
				};
			},
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");
		const executeSpawn = (taskName: string) =>
			spawnTool.execute({
				sessionId: "parent",
				turnId: `turn-${taskName}`,
				toolCallId: `spawn-${taskName}`,
				signal: new AbortController().signal,
				input: {
					task_name: taskName,
					message: `Inspect ${taskName}.`,
					agent_type: "general",
				},
			});

		await executeSpawn("first");
		currentView = secondView;
		await executeSpawn("second");

		expect(received).toEqual([firstView, secondView]);
		await runtime.dispose();
	});

	it("reads an injected type registry live and delegates child creation to the injected factory", async () => {
		const registry = new SubagentTypeRegistry<CodingAgentSubagentProfile>();
		const create = vi.fn<CodingAgentSubagentChildFactory["create"]>(async () => completedChild("custom-child"));
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			typeRegistry: registry,
			createChildFactory: () => ({ create }),
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");
		const request = {
			description: "Review repository",
			task_name: "review_repo",
			message: "Review the repository.",
			agent_type: "reviewer",
		};

		await expect(
			spawnTool.execute({
				sessionId: "parent",
				turnId: "turn-before-register",
				toolCallId: "spawn-before-register",
				signal: new AbortController().signal,
				input: request,
			}),
		).rejects.toThrow('Unknown agent_type "reviewer"');

		registry.register({
			id: "reviewer",
			label: "Reviewer",
			description: "Review code without changing it.",
			profile: {
				activation: { mode: "explicit", toolNames: [] },
				inheritParentMcp: false,
				systemPromptAddon: "Review only.",
				forkParentContext: true,
				includeTodo: false,
			},
		});
		const signal = new AbortController().signal;
		await expect(
			spawnTool.execute({
				sessionId: "parent",
				turnId: "turn-after-register",
				toolCallId: "spawn-after-register",
				signal,
				input: request,
			}),
		).resolves.toBeDefined();
		await vi.waitFor(() => expect(runtime.list()[0]?.status).toBe("completed"));
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ agentType: "reviewer", taskName: "review_repo" }),
			expect.objectContaining({ id: "reviewer" }),
			[],
			expect.any(AbortSignal),
		);

		await runtime.dispose();
	});

	it("injects custom type tools into the default Coding Agent child without changing their execution contract", async () => {
		const registry = new SubagentTypeRegistry<CodingAgentSubagentProfile>().register({
			id: "reviewer",
			label: "Reviewer",
			description: "Review code.",
			profile: {
				activation: { mode: "explicit", toolNames: [] },
				inheritParentMcp: false,
				systemPromptAddon: "Review only.",
				forkParentContext: false,
				includeTodo: false,
				createRuntimeTools: () => [
					{
						tool: {
							name: "review_code",
							label: "Review code",
							description: "Review code.",
							inputSchema: Type.Object({}),
							execute: async () => ({ content: [{ type: "text", text: "reviewed" }] }),
						},
						scopeUse: ["cli"],
						category: "external",
					},
				],
			},
		});
		const compositionRequests: CodingAgentSubagentChildCompositionRequest[] = [];
		const childOptions: unknown[] = [];
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			typeRegistry: registry,
			createChildComposition: async (request) => {
				compositionRequests.push(request);
				return {
					createSession: async (options) => {
						childOptions.push(options);
						return childSession(options.sessionId, []);
					},
					resumeSession: async (options) => childSession(options.sessionId, []),
					appendSessionContext() {},
					async deliverSessionContext() {},
					async dispose() {},
				};
			},
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");

		await spawnTool.execute({
			sessionId: "parent",
			turnId: "turn-custom-tool",
			toolCallId: "spawn-custom-tool",
			signal: new AbortController().signal,
			input: {
				description: "Review repository",
				task_name: "review_custom",
				message: "Review the repository.",
				agent_type: "reviewer",
			},
		});
		expect(compositionRequests[0]?.activation).toEqual({
			mode: "explicit",
			toolNames: ["review_code", "report_to_parent"],
		});
		expect(childOptions[0]).toMatchObject({
			sessionRuntimeTools: expect.arrayContaining([
				expect.objectContaining({ tool: expect.objectContaining({ name: "review_code" }) }),
				expect.objectContaining({ tool: expect.objectContaining({ name: "report_to_parent" }) }),
			]),
		});

		await runtime.dispose();
	});

	it("uses and releases a host-owned isolated workspace lease", async () => {
		const registry = new SubagentTypeRegistry<CodingAgentSubagentProfile>().register({
			id: "isolated",
			label: "Isolated",
			description: "Runs in an isolated host workspace.",
			profile: {
				systemPromptAddon: "Stay isolated.",
				workspacePolicy: { mode: "isolated", fallback: "error" },
			},
		});
		const release = vi.fn(async () => {});
		const acquire = vi.fn(async () => ({
			cwd: "C:\\workspace\\.subagents\\isolated",
			mode: "isolated" as const,
			release,
		}));
		const compositionRequests: CodingAgentSubagentChildCompositionRequest[] = [];
		const runtime = createCodingAgentSubagentSessionAssembly({
			...baseOptions(),
			typeRegistry: registry,
			workspacePort: { acquire },
			createChildComposition: async (request) => {
				compositionRequests.push(request);
				return {
					createSession: async (options) => childSession(options.sessionId, []),
					resumeSession: async (options) => childSession(options.sessionId, []),
					appendSessionContext() {},
					async deliverSessionContext() {},
					async dispose() {},
				};
			},
		});
		if (!runtime) throw new Error("Expected enabled Subagent runtime");
		const spawnTool = runtime.readTools().find(({ name }) => name === "spawn_agent");
		if (!spawnTool) throw new Error("Expected spawn_agent tool");

		await spawnTool.execute({
			sessionId: "parent",
			turnId: "turn-isolated",
			toolCallId: "spawn-isolated",
			signal: new AbortController().signal,
			input: {
				task_name: "isolated_task",
				message: "Run in the leased workspace.",
				agent_type: "isolated",
			},
		});
		await vi.waitFor(() => expect(runtime.list()[0]?.status).toBe("completed"));

		expect(acquire).toHaveBeenCalledWith(
			expect.objectContaining({
				parentCwd: "C:\\workspace",
				taskName: "isolated_task",
				policy: { mode: "isolated", fallback: "error" },
			}),
		);
		expect(compositionRequests[0]?.cwd).toBe("C:\\workspace\\.subagents\\isolated");
		expect(release).not.toHaveBeenCalled();

		await runtime.dispose();
		expect(release).toHaveBeenCalledOnce();
	});
});

async function startManaged(entries: RuntimeCustomEntryInput[]) {
	const children = new Map<string, { prompts: string[]; context?: string }>();
	async function open(options: CodingAgentSubagentChildSessionOptions) {
		const prompts: string[] = [];
		children.set(options.sessionId, { prompts, context: options.systemPromptVolatileAddon });
		return Object.assign(childSession(options.sessionId, prompts), {
			sessionPath: `C:\\conversations\\.subagents\\parent\\${options.sessionId}.conversation.jsonl`,
			readState: () => ({ isStreaming: false, model: MODEL, thinkingLevel: "off" }),
		});
	}
	const runtime = createCodingAgentSubagentSessionAssembly({
		...baseOptions(),
		managed: {
			readCatalog: () => ({ settings: defaultSubagentSettings(), plugins: [] }),
			readModel: () => MODEL,
			readModels: () => [MODEL],
			readMode: () => "full-access",
			readThinkingLevel: () => "off",
			readSkills: () => null,
			readTools: () => ["read", "edit"],
			isPlan: () => false,
		},
		createChildComposition: async () => ({
			createSession: open,
			resumeSession: open,
			appendSessionContext() {},
			async deliverSessionContext() {},
			async dispose() {},
		}),
	});
	if (!runtime) throw new Error("Expected managed runtime");
	await runtime.initialize(
		{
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
		},
		{
			async appendCustomEntry(entry) {
				entries.push(entry);
			},
		},
	);
	const call = (input: Record<string, unknown>) =>
		runtime.readTools()[0].execute({
			sessionId: "parent",
			turnId: "turn",
			toolCallId: "call",
			signal: new AbortController().signal,
			input,
		});
	return { children, call, runtime };
}

function baseOptions() {
	return {
		enabled: true,
		cwd: "C:\\workspace",
		scenario: "cli" as const,
		readParentSessionId: () => "parent",
		readParentSessionPath: () => "C:\\conversations\\parent.conversation.jsonl",
		readParentMessages: async (): Promise<readonly Message[]> => [],
		readModel: () => MODEL,
		readThinkingLevel: () => "off" as const,
		readInheritedMcpView: async () => ({ tools: [] }) as McpRuntimeToolView,
		readParentToolActivation: () => ({ mode: "scope", scope: "cli" }) as const,
		createChildComposition: async () => {
			throw new Error("disabled assembly must not create a child composition");
		},
		assessChildSessionPath: async () => "valid" as const,
		hookRuntime: {
			async runSubagentStart() {
				return emptyHookDispatchOutcome();
			},
			async runSubagentStop() {
				return emptyHookDispatchOutcome();
			},
			async recordAdditionalContexts() {},
		} satisfies Pick<EcosystemHookRuntime, "recordAdditionalContexts" | "runSubagentStart" | "runSubagentStop">,
		resourceContext: {
			async deliverAsyncContext() {},
			async reportObservation() {},
		} satisfies Pick<RuntimeResourceContext, "deliverAsyncContext" | "reportObservation">,
	};
}

function childSession(sessionId: string, promptInputs: string[]): RuntimeSession {
	const session = {
		sessionId,
		createCoreAssembly: () => ({
			lifecycle: { sessionPath: `C:\\conversations\\.subagents\\parent\\${sessionId}.conversation.jsonl` },
		}),
		prompt: async ({ text }: { readonly text: string }) => {
			promptInputs.push(text);
		},
		abort: async () => {},
		readState: () => ({ isStreaming: false }),
		readMessages: (): readonly Message[] => [],
		dispose: async () => {},
		subscribe: () => () => {},
	};
	return session as unknown as RuntimeSession;
}

function completedChild(sessionId: string) {
	return {
		sessionId,
		async prompt() {},
		async sendMessage() {},
		async followUp() {},
		abort() {},
		async waitForIdle() {},
		isStreaming: () => false,
		getLastAssistantText: () => "done",
		dispose() {},
		subscribe: () => () => {},
	};
}

const MODEL: Model<Api> = {
	id: "subagent-model",
	name: "Subagent Model",
	api: "openai-responses",
	provider: "test",
	baseUrl: "https://example.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8_000,
	maxTokens: 1_000,
};
