import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type Context,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type ToolCall,
	Type,
} from "@tengen/ai";
import {
	type EcosystemHookAdapter,
	type EcosystemHookEvent,
	EcosystemHookRuntime,
	emptyHookDispatchOutcome,
	type HookDispatchOutcome,
} from "@tengen/ecosystem-adapter/hooks";
import type { RuntimeModel } from "@tengen/runtime-core";
import {
	FeatureCompiler,
	RandomIdGenerator,
	RuntimeCapabilityComposition,
	type ToolPolicy,
} from "@tengen/runtime-core/kernel";
import type { DurableOperations, DurableProduct } from "@tengen/runtime-pi-durable";
import { onTestFinished } from "vitest";
import { AgentSessionConfiguration } from "../../src/agent-configuration/session-configuration.js";
import { createDefaultCodingAgentContextRuntime } from "../../src/compaction/runtime/context-runtime.js";
import { createCodingToolsRuntimeComposition } from "../../src/composition/tool-surface/runtime-tools-composition.js";
import { acquireProductTurn } from "../../src/composition/turn/acquire-product-turn.js";
import { createCodingAgentTurnCapabilitySessionAssembly } from "../../src/composition/turn/capability-session-assembly.js";
import { CodingAgentImageSettingsSnapshotRouter } from "../../src/composition/turn/image-settings-snapshot-router.js";
import { ExtensionRunner } from "../../src/extensions/index.js";
import { CodingAgentExtensionRunBridge } from "../../src/extensions/runtime/extension-run-bridge.js";
import { CodingAgentPlanModeRuntime } from "../../src/features/plan-mode/index.js";
import { CodingAgentTodoContinuationSource } from "../../src/features/todo/todo-continuation-source.js";
import { CodingAgentTodoRuntime } from "../../src/features/todo/todo-runtime.js";
import { CodingAgentToolDisclosureRuntime } from "../../src/features/tool-disclosure/index.js";
import type { AgentPluginRuntimeConfig, AgentPluginRuntimeEffect } from "../../src/model-context/index.js";
import { createCodingAgentImageTextProjection } from "../../src/model-context/model-call-message-finalizer.js";
import { createCodingAgentModelRuntime } from "../../src/models/index.js";
import { PluginToolEffectCommits } from "../../src/plugins/runtime/tool-effect-commits.js";
import type { CodingAgentPluginRuntimeSource } from "../../src/runtime-contracts/index.js";
import { createExtensionSessionView } from "../fixtures/extension-session-view.js";
import { createFileAuthStorage } from "../fixtures/file-auth-storage.js";
import { discoverAndLoadExtensions } from "../fixtures/node-extension-host.js";
import { createTestSessionResourceRuntime } from "../fixtures/node-resource-runtime.js";
import { isolatedHost, model } from "./isolated-host.js";

export function call(name: string, id: string, args: Record<string, unknown> = { value: "original" }): ToolCall {
	return { type: "toolCall", name, id, arguments: args };
}

export function block(content: string): AgentPluginRuntimeEffect {
	return {
		type: "addBlock",
		block: {
			type: "plugin",
			id: `plugin.example.${content}`,
			source: { kind: "plugin", pluginId: "example" },
			content,
			priority: 700,
			enabled: true,
		},
	};
}

function contributions(revision: string, timeoutMs?: number): AgentPluginRuntimeConfig {
	const base = { pluginId: "example", activationId: revision };
	return {
		systemPromptProviderContributions: [{ ...base, id: "instructions", handlerId: `instructions-${revision}` }],
		continuationContributions: [{ ...base, id: "resume", handlerId: `resume-${revision}` }],
		toolContributions: ["initialize_example", "publish_example"].map((name) => ({
			...base,
			id: name,
			name,
			handlerId: `${name}-${revision}`,
			description: `${name} ${revision}`,
			scope_use: ["cli"],
			timeoutMs,
			parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
		})),
	};
}

interface Scenario {
	readonly pluginRuntime?: CodingAgentPluginRuntimeSource;
	readonly hookAdapters?: readonly EcosystemHookAdapter[];
	readonly scope?: "project" | "conversation" | "cli";
	readonly replies: readonly (ToolCall | string)[];
	readonly progressive?: boolean;
	readonly timeoutMs?: number;
	readonly lockedTodo?: boolean;
	readonly beforeStart?: boolean;
	readonly fixedGeneration?: boolean;
	readonly operations?: DurableOperations;
	readonly onRequest?: (n: number, todo: CodingAgentTodoRuntime) => void;
	readonly authorize?: ToolPolicy["authorize"];
	readonly hook?: (event: EcosystemHookEvent) => Partial<HookDispatchOutcome> | undefined;
	readonly invoke?: CodingAgentPluginRuntimeSource["invokeTool"];
	readonly continuation?: CodingAgentPluginRuntimeSource["invokeContinuation"];
}

export async function productSession(scenario: Scenario) {
	const requests: Context[] = [];
	const calls: { handler: string; input: unknown }[] = [];
	const trace: string[] = [];
	const todo = new CodingAgentTodoRuntime();
	if (scenario.lockedTodo) todo.initializeTodoItems(["finish review"], "scene");
	let config = contributions("a", scenario.timeoutMs);
	const fixture = await isolatedHost((_, context) => {
		const response = scenario.replies[requests.length];
		requests.push(context);
		if (response === undefined) throw new Error("Unexpected additional request");
		scenario.onRequest?.(requests.length, todo);
		// 普通目录刷新只能影响下一次准入。
		if (!scenario.pluginRuntime && !scenario.fixedGeneration && requests.length === 1)
			config = contributions("b", scenario.timeoutMs);
		const stream = createAssistantMessageEventStream();
		const message = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
		message.stopReason = typeof response === "string" ? "stop" : "toolUse";
		message.content.push(typeof response === "string" ? { type: "text", text: response } : response);
		stream.push({ type: "done", reason: message.stopReason, message });
		return stream;
	});
	const { workspace: cwd, sessionId } = fixture;
	const hooks = new EcosystemHookRuntime({
		host: {
			cwd,
			getSessionId: () => sessionId,
			getTranscriptPath: () => join(cwd, "fixture"),
			getModelId: () => model.id,
			abortCurrentRun() {},
		},
		initialSessionStartSource: "startup",
		loadAdapters: async () => [
			...(scenario.hookAdapters ?? []),
			{
				id: "example",
				supports: () => true,
				async dispatch(event) {
					trace.push(event.eventName);
					return { ...emptyHookDispatchOutcome(), ...scenario.hook?.(event) };
				},
			},
		],
	});
	const configuration = () =>
		new AgentSessionConfiguration(
			undefined,
			() => "config",
			() => 1,
		);
	let agentConfiguration = configuration();
	const activation = { mode: "scope", scope: scenario.scope ?? "cli" } as const;
	const codingTools = createCodingToolsRuntimeComposition({
		cwd,
		environment: { registrations: [], dispose() {} },
		activation,
	});
	const contextRuntime = createDefaultCodingAgentContextRuntime({
		hookRuntime: hooks,
		resolveApiKey: () => undefined,
		generateCompaction: async () => {
			throw new Error("Unexpected summary");
		},
	});
	const todoContinuation = new CodingAgentTodoContinuationSource({ state: todo });
	const effects = new PluginToolEffectCommits();
	const extensionEvents = new CodingAgentExtensionRunBridge();
	let unbind: (() => Promise<void>) | undefined;
	const readAgentPlugins = scenario.pluginRuntime?.readAgentPlugins ?? (() => config);
	let assembly: Awaited<ReturnType<typeof createCodingAgentTurnCapabilitySessionAssembly>> | undefined;
	let capabilities: RuntimeCapabilityComposition | undefined;
	onTestFinished(async () => {
		await fixture.dispose();
		await capabilities?.close();
		await assembly?.dispose();
		await unbind?.();
		await todo.dispose();
		contextRuntime.dispose();
		agentConfiguration.dispose();
		await codingTools.dispose();
	});
	if (scenario.beforeStart) {
		const directory = join(cwd, "extensions");
		await mkdir(directory);
		await writeFile(
			join(directory, "startup.ts"),
			`
			export default function(extension) {
				let count=0;
				extension.on("before_agent_start", async event => ({
					message:{customType:"fixture",display:false,content:"extension-hidden-"+(++count)+":"+event.systemPrompt.includes("instructions-a")}
				}));
			}
		`,
		);
		const { extensions, runtime } = await discoverAndLoadExtensions([], cwd, cwd);
		unbind = extensionEvents.bind(
			new ExtensionRunner(
				extensions,
				runtime,
				cwd,
				createExtensionSessionView(cwd),
				createCodingAgentModelRuntime(createFileAuthStorage(join(cwd, "auth.json"))),
			),
		);
	}
	async function compose(runtime: RuntimeModel) {
		assembly = await createCodingAgentTurnCapabilitySessionAssembly({
			agentConfiguration,
			readAllAgentPlugins: readAgentPlugins,
			session: { initialSessionId: sessionId, readSessionId: () => sessionId, cwd, scenario: activation.scope },
			activation: {
				resolve: () => activation,
				readAgentMode: () => undefined,
				readAgentPlugins,
				readActiveToolNamesOverride: () => undefined,
			},
			prompt: {
				resourceSource: readAgentPlugins()?.skillPathContributions?.length
					? createTestSessionResourceRuntime({
							cwd,
							includeAgentSkills: false,
							agentDir: join(cwd, "agent"),
							skillLocations: {
								managedSkillsDir: join(cwd, "skills"),
								manifestPath: join(cwd, "skills-manifest.json"),
							},
						})
					: undefined,
				systemPromptOptionsResolver: async () => ({ cwd }),
			},
			baseCapabilities: {
				...codingTools.capabilities,
				toolPolicy: { authorize: scenario.authorize ?? (async () => true) },
			},
			codingTools,
			executionRuntime: { ownsTool: () => false, readAvailableTools: () => new Map() },
			specializedToolFeature: {
				id: "product",
				async prepare() {
					return {
						async contribute() {
							return {};
						},
						async dispose() {},
					};
				},
			},
			specializedToolRegistrations: [],
			pluginRuntime: scenario.pluginRuntime ?? {
				readAgentPlugins,
				invokeSystemPrompt: async ({ handlerId }) => {
					trace.push(handlerId);
					return [block(handlerId), { type: "setToolEnabled", toolName: "publish_example", enabled: false }];
				},
				invokeTool: async (invocation, signal) => {
					calls.push({ handler: invocation.handlerId, input: invocation.input });
					if (scenario.invoke) return scenario.invoke(invocation, signal);
					if (invocation.toolName === "publish_example") return { value: "published", effects: [] };
					return {
						value: { text: "ready", cards: [{ type: "example", id: "card" }] },
						effects: [
							block("approved-effect"),
							{ type: "setToolEnabled", toolName: "publish_example", enabled: true },
						],
					};
				},
				invokeContinuation: scenario.continuation,
				handlerLeaseProvider: {
					bindForTurn: (_plugins, { turnId }) => {
						trace.push(`acquire:${turnId}`);
						return {
							release() {
								trace.push(`release:${turnId}`);
							},
						};
					},
				},
			},
			toolEffectCommits: effects,
			continuationSources: [{ id: "todo", priority: 100, collect: (c) => todoContinuation.collect(c) }],
			planModeRuntime: new CodingAgentPlanModeRuntime({ createEntryId: () => "plan", now: () => 1 }),
			todoRuntime: todo,
			contextRuntime,
			conversationContextProjector: { project: () => [] },
			modelRuntime: runtime,
			hookRuntime: hooks,
			extensionEvents,
			imageSettingsSnapshots: new CodingAgentImageSettingsSnapshotRouter(),
			imageTextProjection: createCodingAgentImageTextProjection(),
			mcpCatalog: () => [],
			toolDisclosure: new CodingAgentToolDisclosureRuntime({
				readConfiguredMode: () => (scenario.progressive ? "progressive" : "full"),
				readPluginTools: () => readAgentPlugins()?.toolContributions ?? [],
				readMcpCatalog: () => [],
			}),
		});
		capabilities = await RuntimeCapabilityComposition.create({
			initialDefinition: assembly.capabilityDefinition,
			compiler: new FeatureCompiler({
				idGenerator: scenario.fixedGeneration ? { next: () => "fixture:v1" } : new RandomIdGenerator(),
			}),
			modelBindingProvider: runtime,
		});
		return capabilities;
	}
	const open = (sessionPath?: string) =>
		fixture.open({
			sessionPath,
			extend(runtime) {
				const ready = compose(runtime);
				const product: DurableProduct = {
					async acquire(context) {
						const capabilities = await ready;
						if (!assembly) throw new Error("Missing Turn assembly");
						return acquireProductTurn(context, {
							capabilities,
							plugins: readAgentPlugins(),
							operations: scenario.operations?.tools,
							available: assembly.readAvailableTools(),
							effects,
							hooks,
						});
					},
				};
				return { product, operations: scenario.operations };
			},
		});
	const opened = await open();
	async function reopen() {
		await fixture.close();
		await capabilities?.close();
		await assembly?.dispose();
		agentConfiguration.dispose();
		agentConfiguration = configuration();
		return open(opened.sessionPath);
	}
	return { ...fixture, ...opened, requests, calls, trace, reopen };
}
