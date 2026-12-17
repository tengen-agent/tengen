import { type Api, createAssistantMessage, createAssistantMessageEventStream, type Model, Type } from "@tengen/ai";
import { RuntimeHost, RuntimeModel } from "@tengen/runtime-core";
import { PassthroughContextStrategy, type RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import { createDurableSessionBackend, type DurableControl, type DurableOperations } from "../src/index.js";

export const sessionId = "queue-recovery";
const model: Model<Api> = {
	id: "queue",
	name: "Offline",
	provider: "fixture",
	api: "openai-responses",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const read: RuntimeToolDefinition = {
	name: "read",
	label: "Read",
	description: "Read",
	inputSchema: Type.Object({}),
	async execute() {
		throw new Error("Unexpected direct execution");
	},
};

export function reply(tool = false) {
	const output = createAssistantMessageEventStream();
	const message = createAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
	message.stopReason = tool ? "toolUse" : "stop";
	message.content.push(
		tool ? { type: "toolCall", name: "render", id: "call", arguments: {} } : { type: "text", text: "done" },
	);
	output.push({ type: "done", reason: message.stopReason, message });
	return output;
}

export interface Scenario {
	response?(index: number): ReturnType<typeof reply>;
	acquire?(text?: string): void;
	summarize?(): void;
	operations?: DurableOperations;
}

export async function openQueue(directory: string, scenario: Scenario = {}, sessionPath?: string) {
	const calls: string[] = [];
	const bindings: string[] = [];
	let control!: DurableControl;
	const host = new RuntimeHost({
		sessionBackend: createDurableSessionBackend({
			directory,
			async bind() {
				const runtime = new RuntimeModel({
					initialModel: model,
					initialThinkingLevel: "off",
					catalog: { refresh() {}, listAvailable: () => [model], find: () => model },
					credentials: { resolve: async () => "offline", refreshAuth: async () => undefined },
				});
				return {
					sessionId,
					cwd: directory,
					agentId: "queue",
					revision: "r1",
					model: runtime,
					read,
					operations: scenario.operations,
					attachControl(port) {
						control = port;
					},
					stream(_, context) {
						calls.push(JSON.stringify(context.messages.at(-1)?.content));
						return scenario.response?.(calls.length) ?? reply();
					},
					product: {
						async acquire(context) {
							const text = context.request?.displayText;
							if (text) bindings.push(text);
							scenario.acquire?.(text);
							return {
								modelBinding: await runtime.bind(context),
								compaction: { automatic: true, keepRecentTokens: 1 },
								authorizeOperation: async (tool) => tool.name === "render",
								snapshot: {
									id: context.operationId,
									instructions: [],
									tools: new Map([["render", { ...read, name: "render" }]]),
									toolPolicy: { authorize: async () => true },
									contextProviders: [],
									contextStrategy: new PassthroughContextStrategy(),
									contextSummaryStrategy: {
										async summarizeContext() {
											scenario.summarize?.();
											return { summary: "summary", tokensBefore: 10 };
										},
									},
									tokenBudget: 30000,
									reservedOutputTokens: 1000,
									observers: [],
								},
								async release() {},
							};
						},
					},
					async dispose() {},
				};
			},
		}),
	});
	try {
		const session = await host.createConversation({
			sessionId,
			sessionPath,
			cwd: directory,
			executionMode: "sandbox",
		});
		return { host, session, calls, bindings, control };
	} catch (error) {
		await host.close();
		throw error;
	}
}
