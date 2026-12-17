import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessage, createAssistantMessageEventStream, Type } from "@tengen/ai";
import { RuntimeHost, RuntimeModel } from "@tengen/runtime-core";
import { PassthroughContextStrategy } from "@tengen/runtime-core/kernel";
import { createDurableIpc, createDurablePeer } from "@tengen/runtime-node/durable";
import { createDurableSessionBackend, type DurableProductLease } from "@tengen/runtime-pi-durable";

import { CodingAgentToolDisclosureRuntime } from "../../src/features/tool-disclosure/tool-disclosure-runtime.js";
import { TOOL_SEARCH_DESCRIPTION, toolSearchSchema } from "../../src/features/tool-disclosure/tool-search-tool.js";
import type { AgentPluginRuntimeConfig, AgentPluginToolContribution } from "../../src/model-context/index.js";
import { CodingAgentPluginRunOrchestrator } from "../../src/plugins/runtime/run-orchestrator.js";
import { PluginToolEffectCommits } from "../../src/plugins/runtime/tool-effect-commits.js";
import {
	boundPlugin,
	CodingAgentPluginToolRuntime,
	invokeManagedPlugin,
} from "../../src/plugins/runtime/tool-runtime.js";

const [directory, stage, path] = process.argv.slice(2);
if (!process.send || !directory.startsWith(join(import.meta.dirname, ".operation-")))
	throw new Error("Expected isolated Worker");
const family = "operation-family";
const subject = "sandbox-agent";
const peer = createDurablePeer({
	role: "worker",
	peer: "host",
	subject,
	family,
	epoch: path ? 2 : 1,
	transport: createDurableIpc(process),
});
await peer.connect();
const model = {
	id: "offline",
	provider: "fake",
	api: "openai-responses",
	name: "Fake",
	input: ["text" as const],
	reasoning: false,
	baseUrl: "https://model.invalid",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 1024,
};
const runtime = new RuntimeModel({
	initialModel: model,
	initialThinkingLevel: "off",
	credentials: { resolve: async () => "fake", refreshAuth: async () => undefined },
	catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
});
const file = join(directory, "contribution.json");
const installed: AgentPluginToolContribution | undefined = existsSync(file)
	? JSON.parse(readFileSync(file, "utf8"))
	: undefined;
if (
	installed &&
	(installed.name !== "render_remotion_video" || !installed.activationId || installed.pluginId !== "remotion-renderer")
)
	throw new Error("Unexpected isolated plugin");
const scenario = installed ? "project" : "cli";
const name = installed?.name ?? "render";
const parameters =
	installed?.parameters ?? Type.Object({ item: Type.String(), quantity: Type.Optional(Type.Number()) });
let interrupted = false;
let resubscribed: string | undefined;
const batch = stage.startsWith("batch");
const checkpoints = new Set<string>();
function checkpoint(phase: string) {
	checkpoints.add(phase);
	if (checkpoints.size === 3) process.exit(77);
}
const progressive = ["parked", "resume-parked", "missing-post", "replaced-plugin"].includes(stage);
const projected = stage.startsWith("projected");
const managedPlugin = progressive || projected;
const disclosure = new CodingAgentToolDisclosureRuntime({
	readConfiguredMode: () => "progressive",
	readPluginTools: () => [{ name, pluginId: installed?.pluginId ?? "fixture" }],
	readMcpCatalog: () => [],
});
const effectStage = stage.startsWith("effects");
const plugin = {
	pluginId: installed?.pluginId ?? "fixture",
	toolId: installed?.id ?? name,
	activationId: installed?.activationId ?? (stage === "replaced-plugin" ? "fixture-v2" : "fixture-v1"),
};
const readAgentPlugins = (): AgentPluginRuntimeConfig => ({
	toolContributions: installed
		? [installed]
		: [
				{
					...plugin,
					id: "render",
					name,
					handlerId: "render-v1",
					parameters,
					description: "Managed render",
					scope_use: ["cli"],
				},
			],
});
const effects = new PluginToolEffectCommits();
const orchestrator = new CodingAgentPluginRunOrchestrator({
	session: { id: family, cwd: directory, scenario },
	readAgentPlugins,
	effectCommits: effects,
});
const plugins = new CodingAgentPluginToolRuntime({
	readAgentPlugins,
	effectCommits: effects,
	runOrchestrator: orchestrator,
	resolveActivation: () => ({ mode: "scope", scenario }),
	invokeTool: async () => {
		if (stage !== "effects") throw new Error("Unmanaged plugin invocation");
		appendFileSync(join(directory, "handlers"), "render\n", { flush: true });
		return { value: "prepared", effects: [{ type: "setToolEnabled", toolName: "render", enabled: false }] };
	},
});
async function product(binding: { operationId: string } | { turnId: string }): Promise<DurableProductLease> {
	const effectsLease = effects.bind(
		"operationId" in binding ? binding.operationId : binding.turnId,
		readAgentPlugins(),
	);
	return {
		modelBinding: await runtime.bind(),
		stagedTool: effectsLease.stagedTool,
		committedTool: effectsLease.committedTool,
		restoreTools: (proofs, consumed) =>
			effectsLease.restoreTools(proofs, (name, id) => name === "render" && id === "fixture", consumed),
		catalog: progressive
			? [
					{ name, description: "Managed render", inputSchema: parameters },
					{ name: "tool_search", description: TOOL_SEARCH_DESCRIPTION, inputSchema: toolSearchSchema },
				]
			: undefined,
		invokeOperation: managedPlugin ? invokeManagedPlugin : undefined,
		// 该隔离贡献未声明结果拦截器；仍需精确认领原工具和调用身份。
		restoreOperation: (toolName, callId) =>
			progressive && stage !== "missing-post" && toolName === name && callId === "render-call"
				? {
						async finish(result) {
							return result;
						},
					}
				: undefined,
		authorizeOperation: async (tool) =>
			tool.name === name &&
			stage !== "denied" &&
			(!managedPlugin || boundPlugin(tool)?.activationId === plugin.activationId),
		snapshot: {
			id: stage === "upgrade" ? "product-v2" : "product-v1",
			instructions: [],
			modelCallFrameComposer:
				managedPlugin || effectStage
					? {
							async compose(context) {
								const { frame, availableTools } = plugins.compose(context, context.frame.tools);
								const composed = await orchestrator.compose({
									context: { ...context, frame },
									availableTools,
									createDraft: () => ({ blocks: [], metadata: { cwd: directory, dateTime: "2026-12-17" } }),
								});
								if (effectStage || projected) return { ...frame, tools: composed.tools };
								const { listed, unlisted } = disclosure.partition({
									activation: { mode: "scope", scope: scenario },
									eligible: composed.tools,
								});
								return { ...frame, tools: listed, unlistedTools: unlisted };
							},
						}
					: undefined,
			contextProviders: [],
			contextStrategy: new PassthroughContextStrategy(),
			toolPolicy: {
				authorize: async ({ input }) =>
					!(batch && typeof input === "object" && input && "item" in input && input.item === "denied"),
			},
			tokenBudget: 30000,
			reservedOutputTokens: 1000,
			observers: [],
			inputRequestPreparer: {
				async prepare(request) {
					const payload = request.payload;
					if (
						installed &&
						(!payload ||
							typeof payload !== "object" ||
							!("attachments" in payload) ||
							!Array.isArray(payload.attachments) ||
							payload.attachments[0]?.path !== join(directory, "sample"))
					)
						throw new Error("Missing input attachment");
					return {
						action: "continue",
						input: {
							message: {
								role: "user",
								content: installed ? `${request.displayText} [sample]` : request.displayText,
								timestamp: 1,
							},
						},
					};
				},
			},
			tools: new Map([
				[
					name,
					{
						name,
						label: "Render",
						supportsParallelToolCalls: batch,
						description: "Managed render",
						inputSchema: parameters,
						async execute() {
							throw new Error("Direct execution prohibited");
						},
					},
				],
			]),
		},
		async release() {
			effectsLease.release();
		},
	};
}
const host = new RuntimeHost({
	sessionBackend: createDurableSessionBackend({
		directory,
		bind: async () => ({
			sessionId: family,
			agentId: "product",
			revision: "r1",
			cwd: directory,
			model: runtime,
			product: { acquire: product, restore: product },
			read: {
				name: "read",
				description: "Read",
				label: "Read",
				inputSchema: Type.Object({}),
				async execute() {
					throw new Error("Unexpected read");
				},
			},
			operations: effectStage
				? undefined
				: {
						subject,
						tools: [
							{
								name,
								description: "Managed render",
								target: stage === "changed" ? "resource-v2" : "resource-v1",
								plugin: managedPlugin ? plugin : undefined,
								supportsParallelToolCalls: batch,
								parameters: projected ? Type.Object({}, { additionalProperties: true }) : parameters,
							},
						],
						async start(key, input) {
							if (stage === "before") process.exit(77);
							const result = await peer.request("operation.start", { ...key, input });
							if (stage === "batch" && key.callId === "issued") {
								checkpoint("issued");
								await new Promise<never>(() => {});
							}
							if (stage === "receipt" || stage === "continue") process.exit(77);
							if (stage === "lost") throw new Error("lost receipt");
							return result;
						},
						get: (key) => peer.request("operation.get", key),
						cancel: (key) => peer.request("operation.cancel", key),
						async wait(key) {
							if (stage === "batch") {
								checkpoint("waiting");
								await new Promise<never>(() => {});
							}
							if (stage === "batch-recover") return;
							if (stage === "parked") process.exit(77);
							if (stage !== "resume-parked" || resubscribed) throw new Error("Unexpected subscription");
							resubscribed = key.operationId;
						},
					},
			stream(_model, context) {
				appendFileSync(join(directory, "requests"), "request\n", { flush: true });
				const result = createAssistantMessageEventStream();
				const message = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
				if (stage === "continue" && !interrupted) {
					interrupted = true;
					queueMicrotask(() => {
						void host.abort(family);
					});
					return result;
				}
				const last = context.messages.at(-1);
				if (installed && stage === "resume-parked") {
					const replies = context.messages.filter(
						(m) => m.role === "toolResult" && (m.toolCallId === "render-call" || m.toolName === name),
					);
					if (
						replies.length !== 1 ||
						replies[0] !== last ||
						last?.role !== "toolResult" ||
						last.toolCallId !== "render-call" ||
						last.toolName !== name ||
						!resubscribed ||
						!last.details ||
						typeof last.details !== "object" ||
						!("operationId" in last.details) ||
						last.details.operationId !== resubscribed ||
						last.isError ||
						last.content[0]?.type !== "text" ||
						!last.content[0].text.includes("Rendered Remotion composition")
					)
						throw new Error("Missing original render result");
				}
				if (stage === "parked") {
					const tools = context.tools?.map((tool) => tool.name) ?? [];
					if (last?.role === "user") {
						if (installed && !JSON.stringify(last.content).includes("[sample]"))
							throw new Error("Missing attachment view");
						if (tools.includes(name) || !tools.includes("tool_search")) throw new Error("Expected deferred tool");
						message.stopReason = "toolUse";
						message.content.push({
							type: "toolCall",
							name: "tool_search",
							id: "activate",
							arguments: { query: `select:${name}` },
						});
						result.push({ type: "done", reason: "toolUse", message });
						return result;
					}
					if (
						last?.role !== "toolResult" ||
						last.toolName !== "tool_search" ||
						last.isError ||
						!tools.includes(name)
					)
						throw new Error("Failed to disclose tool");
				}
				if (stage === "batch") {
					message.stopReason = "toolUse";
					for (const id of ["denied", "saved", "issued", "waiting"])
						message.content.push({ type: "toolCall", name, id, arguments: { item: id } });
					result.push({ type: "done", reason: "toolUse", message });
					return result;
				}
				if (stage === "projected" && last?.role === "user") {
					message.stopReason = "toolUse";
					for (const [id, args] of [
						["invalid", {}],
						["valid", { item: "valid" }],
					] as const)
						message.content.push({ type: "toolCall", name, id, arguments: args });
					result.push({ type: "done", reason: "toolUse", message });
					return result;
				}
				if (stage === "effects-recover" && context.tools?.some((t) => t.name === "render"))
					throw new Error("Lost committed plugin effect");
				const first = last?.role === "user" || stage === "parked";
				message.stopReason = first ? "toolUse" : "stop";
				message.content.push(
					first
						? {
								type: "toolCall",
								name,
								id: "render-call",
								arguments: installed
									? { compositionId: "Intro" }
									: { item: "sample", ...(stage === "tool-committed" && { quantity: "2" }) },
							}
						: { type: "text", text: "Final answer" },
				);
				result.push({ type: "done", reason: message.stopReason, message });
				return result;
			},
			async dispose() {},
		}),
	}),
});
try {
	const session = await host.createConversation({
		sessionId: family,
		cwd: directory,
		executionMode: "sandbox",
		sessionPath: path || undefined,
	});
	const input = {
		text: "render once",
		messageId: "sample",
		attachments: [{ kind: "file" as const, path: join(directory, "sample") }],
	};
	if (!path) appendFileSync(join(directory, "path"), session.sessionPath!, { flush: true });
	if (stage === "batch")
		session.subscribe((event) => {
			if (event.type === "tool.end" && event.toolCallId === "saved") checkpoint("saved");
		});
	if (stage === "projected")
		session.subscribe((event) => {
			if (event.type === "tool.end" && event.toolCallId === "valid") process.exit(77);
		});
	if (stage === "tool-committed" || stage === "effects" || stage === "multiline")
		session.subscribe((event) => {
			if (event.type === "conversation.message.appended" && event.message.role === "toolResult") process.exit(77);
		});
	if (
		installed &&
		path &&
		!session
			.readDocument()
			.entries.some((entry) => "attachments" in entry && entry.attachments?.[0]?.path === input.attachments[0].path)
	)
		throw new Error("Missing restored attachment");
	const result = await session.prompt(input);
	if (stage === "committed") process.exit(77);
	if (
		["recover", "resume-parked", "continue", "batch-recover", "effects-recover", "projected-recover"].includes(
			stage,
		) &&
		result?.status === "cancelled"
	)
		await host.continue(family);
	console.log(JSON.stringify({ status: result?.status, path: session.sessionPath, history: session.readHistory() }));
} catch (error) {
	console.log(JSON.stringify({ error: error instanceof Error ? error.message : "unknown" }));
	process.exitCode = 2;
} finally {
	await host.close();
	peer.close();
	if (process.connected) process.disconnect();
}
