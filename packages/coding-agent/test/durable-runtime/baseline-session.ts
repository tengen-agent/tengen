import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Api, type AssistantMessage, AssistantMessageEventStream, type Context, type Model } from "@tengen/ai";
import { RuntimeHost, type RuntimeSessionExecutionObservation, type SessionEvent } from "@tengen/runtime-core";
import { FileConversationRepository } from "@tengen/runtime-node/conversation";
import { nodeRuntimeHostPathServices, nodeRuntimeQueueSidecarStore } from "@tengen/runtime-node/host";
import { nodeSandboxGrantStore } from "@tengen/runtime-node/sandbox";
import type {
	CodingAgentRuntimeCompositionOptions,
	CodingAgentRuntimeSessionOptions,
} from "../../src/composition/contracts/index.js";
import { createCodingAgentRuntimeHostSessionConfig } from "../../src/composition/runtime-host-session-config.js";
import { createCodingAgentRuntimeComposition } from "../fixtures/conversation-persistence.js";

const model: Model<Api> = {
	id: "baseline",
	name: "Recorded model",
	api: "openai-responses",
	provider: "test",
	baseUrl: "https://model.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 128_000,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content,
		stopReason,
		timestamp: Date.now(),
		usage: { input: 13, output: 5, cacheRead: 3, cacheWrite: 1, totalTokens: 22, cost: { ...model.cost, total: 0 } },
	};
}

export interface ModelCall {
	readonly context: Context;
	readonly signal?: AbortSignal;
	readonly sessionId?: string;
}

type Response = string | AssistantMessage;
export interface BaselineOptions {
	readonly responses: readonly (Response | ((call: ModelCall) => Response | Promise<Response>))[];
	readonly session?: Pick<
		CodingAgentRuntimeSessionOptions,
		"agentPlugins" | "invokePluginTool" | "sessionRuntimeTools" | "executionMode" | "enableBackgroundTasks"
	>;
	readonly composition?: Partial<
		Pick<
			CodingAgentRuntimeCompositionOptions,
			| "activation"
			| "additionalHookAdapterFactories"
			| "generateCompaction"
			| "resolveCompactionSettings"
			| "enableSubagents"
			| "readSubagentCatalog"
			| "createSubagentId"
			| "createSessionExecutionEnvironment"
			| "sessionExtensionFunctions"
		>
	>;
}

function recordedStream(message: AssistantMessage) {
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "start", partial: { ...message, content: [] } });
	for (const [contentIndex, part] of message.content.entries()) {
		const partial = { ...message, content: message.content.slice(0, contentIndex + 1) };
		if (part.type === "text") {
			stream.push({
				type: "text_start",
				contentIndex,
				partial: { ...partial, content: [...message.content.slice(0, contentIndex), { type: "text", text: "" }] },
			});
			stream.push({ type: "text_delta", contentIndex, delta: part.text, partial });
			stream.push({ type: "text_end", contentIndex, content: part.text, partial });
		} else if (part.type === "toolCall") {
			stream.push({
				type: "toolcall_start",
				contentIndex,
				partial: { ...partial, content: [...message.content.slice(0, contentIndex), { ...part, arguments: {} }] },
			});
			stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(part.arguments), partial });
			stream.push({ type: "toolcall_end", contentIndex, toolCall: part, partial });
		}
	}
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		stream.push({ type: "error", reason: message.stopReason, error: message, failure: message.failure });
	} else {
		stream.push({ type: "done", reason: message.stopReason, message });
	}
	return stream;
}

/** 每次重开都重建 Host、Composition 和文件仓库；模型脚本与外部调用记录不重置。 */
export async function createBaselineSession(options: BaselineOptions) {
	const root = await mkdtemp(join(process.cwd(), ".s0-baseline-"));
	const workspace = join(root, "workspace");
	const conversationDir = join(root, "conversations");
	const agentDir = join(root, "agent");
	const sessionId = "baseline-root";
	const calls: ModelCall[] = [];
	const events: SessionEvent[] = [];
	const observations: RuntimeSessionExecutionObservation[] = [];
	async function open(sessionPath?: string) {
		const composition = await createCodingAgentRuntimeComposition({
			conversationDir,
			agentDir,
			cwd: workspace,
			workspaceFacts: "Isolated baseline workspace",
			hookConfigLayers: [],
			initialModel: model,
			initialThinkingLevel: "off",
			enableSubagents: false,
			subagentPathPort: { dirname, join },
			activation: { mode: "explicit", toolNames: [] },
			generateCompaction: async () => {
				throw new Error("Unscripted compaction");
			},
			...options.composition,
			modelRegistry: {
				refresh() {},
				getAvailable: () => [model],
				find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
				getApiKey: async () => "test-key",
				setServerToken() {},
				loadRemoteModels: async () => undefined,
			},
			streamFn: async (_, context, streamOptions) => {
				const call = { context, signal: streamOptions?.signal, sessionId: streamOptions?.sessionId };
				const next = options.responses[calls.length];
				calls.push(call);
				if (next === undefined) throw new Error(`Unscripted model request ${calls.length}`);
				const response = typeof next === "function" ? await next(call) : next;
				return recordedStream(
					typeof response === "string" ? assistant([{ type: "text", text: response }]) : response,
				);
			},
		});
		const host = new RuntimeHost({
			sessionBackend: composition.runtimeHostBackend,
			observationPublisher: composition.observations.publisher(),
			queueSidecarStore: nodeRuntimeQueueSidecarStore,
			sandboxGrantStore: nodeSandboxGrantStore,
			pathServices: nodeRuntimeHostPathServices,
		});
		async function dispose() {
			try {
				await host.close();
			} finally {
				await composition.dispose();
			}
		}
		try {
			const session = await host.createConversation(
				createCodingAgentRuntimeHostSessionConfig(
					composition.agentRuntime,
					{ sessionId, cwd: workspace, includeAgentSkills: false, ...options.session },
					{ agentDir, sessionPath },
				),
			);
			session.subscribe((event) => events.push(event));
			session.subscribeExecutionObservations((observation) => {
				observations.push(observation);
			});
			return { host, session, dispose, registry: composition.tools.registry };
		} catch (error) {
			await dispose();
			throw error;
		}
	}
	const cleanup = () => rm(root, { force: true, recursive: true });
	try {
		for (const directory of [workspace, conversationDir, agentDir]) await mkdir(directory);
		let current = await open();
		return {
			get registry() {
				return current.registry;
			},
			get host() {
				return current.host;
			},
			get session() {
				return current.session;
			},
			sessionId,
			workspace,
			conversationDir,
			calls,
			events,
			observations,
			async readJournal(childId?: string) {
				const rootDir = childId ? join(conversationDir, ".subagents", sessionId) : conversationDir;
				const reader = new FileConversationRepository({ rootDir });
				try {
					return (await reader.load(childId ?? sessionId)).events;
				} finally {
					await reader.close();
				}
			},
			async reopen() {
				const path = current.session.sessionPath;
				if (!path) throw new Error("Expected a disk-backed session");
				await current.dispose();
				current = await open(path);
			},
			async close() {
				try {
					await current.dispose();
				} finally {
					await cleanup();
				}
			},
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}
