import {
	type Api,
	createAssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type StreamFunction,
} from "@tengen/ai";
import { RuntimeHost, RuntimeModel } from "@tengen/runtime-core";
import { createDurableSessionBackend } from "../index.js";
import type { DurableChildPolicy } from "./contracts.js";

export const model: Model<Api> = {
	provider: "local",
	id: "test",
	api: "openai-completions",
	name: "Offline",
	baseUrl: "https://fixture.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 2048,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const other = { ...model, id: "other" };
const all = [model, other];
export const item = { type: "reviewer", summary: "review", prompt: "inspect" };
export const input = { text: "review", messageId: "request" };
export function reply(text: string | Record<string, unknown>, target = model) {
	const stream = createAssistantMessageEventStream();
	const reason = typeof text === "string" ? "stop" : "toolUse";
	const message = createAssistantMessage(
		{ model: target.id, api: target.api, provider: target.provider },
		{ stopReason: reason },
	);
	message.content.push(
		typeof text === "string"
			? { type: "text", text }
			: { type: "toolCall", name: "subagent_master", id: "delegate", arguments: text },
	);
	stream.push({ type: "done", reason, message });
	return stream;
}
export function fixture(
	directory: string,
	stream: StreamFunction,
	overrides: Partial<DurableChildPolicy> = {},
	credential = async () => "isolated",
) {
	const backend = createDurableSessionBackend({
		directory,
		bind: async () => ({
			sessionId: "parent",
			agentId: "fixture",
			revision: "one",
			cwd: directory,
			model: new RuntimeModel({
				initialModel: model,
				initialThinkingLevel: "off",
				catalog: {
					refresh() {},
					listAvailable: () => all,
					find: (provider, id) => all.find((m) => m.provider === provider && m.id === id),
				},
				credentials: { resolve: credential, refreshAuth: async () => undefined },
			}),
			read: {
				name: "read",
				label: "Read",
				description: "Parent only",
				inputSchema: { type: "object", properties: {} },
				execute: async () => {
					throw new Error("Unexpected parent read");
				},
			},
			children: {
				revision: "one",
				maxConcurrent: 1,
				maxQueued: 2,
				parentTools: ["read"],
				roles: [{ type: "reviewer", instructions: "Bound child", tools: [] }],
				authorize: () => true,
				...overrides,
			},
			stream,
			dispose: async () => undefined,
		}),
	});
	const host = new RuntimeHost({ sessionBackend: backend });
	return {
		host,
		open: (sessionPath?: string) =>
			host.createConversation({ sessionId: "parent", cwd: directory, executionMode: "sandbox", sessionPath }),
	};
}
