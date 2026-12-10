import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@tengen/ai";
import { AssistantMessageEventStream } from "@tengen/ai";
import type { SessionEvent } from "@tengen/runtime-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodingAgentRuntimeModelSource } from "../../src/adapters/runtime-core/model-runtime-adapter.js";
import type { AgentPluginRuntimeConfig, AgentPluginToolContribution } from "../../src/model-context/index.js";
import type { CodingAgentPluginRuntimeSource } from "../../src/runtime-contracts/plugin-runtime.js";
import {
	createCodingAgentRuntimeComposition,
	type TestCodingAgentRuntimeComposition,
} from "../fixtures/conversation-persistence.js";

const MODEL: Model<Api> = {
	id: "test-model",
	name: "Test Model",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

function modelRegistry(): CodingAgentRuntimeModelSource {
	return {
		refresh() {},
		getAvailable: () => [MODEL],
		find: (provider, modelId) => (provider === MODEL.provider && modelId === MODEL.id ? MODEL : undefined),
		getApiKey: async () => "test-key",
		setServerToken() {},
		loadRemoteModels: async () => undefined,
	};
}

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

class RecordedAssistantStream extends AssistantMessageEventStream {
	constructor(message: AssistantMessage) {
		super();
		queueMicrotask(() => {
			this.push({ type: "start", partial: { ...message, content: [] } });
			this.push({ type: "done", reason: "stop", message });
		});
	}
}

function pluginTool(pluginId: string, name: string, scopeUse: readonly string[]): AgentPluginToolContribution {
	return {
		pluginId,
		id: `${name}-id`,
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		handlerId: `${name}-handler`,
		scope_use: [...scopeUse],
	};
}

function createMutablePluginRuntime(initial: AgentPluginRuntimeConfig | undefined): {
	readonly source: CodingAgentPluginRuntimeSource;
	publish(config: AgentPluginRuntimeConfig | undefined): void;
} {
	let current = initial;
	const listeners = new Set<() => void>();
	return {
		source: {
			readAgentPlugins: () => current,
			subscribe: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			invokeTool: async () => ({ value: "ok", effects: [] }),
		},
		publish(config) {
			current = config;
			for (const listener of listeners) listener();
		},
	};
}

describe("Coding Agent idle plugin active tools projection", () => {
	const compositions: TestCodingAgentRuntimeComposition[] = [];
	const tempDirs: string[] = [];

	afterEach(async () => {
		vi.useRealTimers();
		while (compositions.length > 0) {
			await compositions
				.pop()
				?.dispose()
				.catch(() => undefined);
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) await rm(dir, { recursive: true, force: true });
		}
	});

	it("includes scope-matching plugin tools in readState() before any turn runs and excludes other scenarios", async () => {
		const conversationDir = await mkdtemp(join(tmpdir(), "coding-agent-idle-plugin-tools-"));
		tempDirs.push(conversationDir);
		const pluginRuntime = createMutablePluginRuntime({
			toolContributions: [
				pluginTool("image-gen", "generate_image", ["conversation", "project", "im-claw", "cli"]),
				pluginTool("batch-only", "batch_export", ["batch"]),
			],
		});
		const composition = await createCodingAgentRuntimeComposition({
			conversationDir,
			scenario: "project",
			modelRegistry: modelRegistry(),
			initialModel: MODEL,
			initialThinkingLevel: "off",
			enableSubagents: false,
			createPluginRuntime: () => pluginRuntime.source,
			createToolEnvironment: () => ({ registrations: [], dispose() {} }),
		});
		compositions.push(composition);

		const session = await composition.createSession({ sessionId: "existing-project-session" });

		const state = session.readState();
		expect(state.activeToolNames).toContain("generate_image");
		expect(state.activeToolNames).not.toContain("batch_export");
		expect(session.readActiveToolNames()).toContain("generate_image");
	});

	it("emits active_tools_update when plugins register or disable tools while an existing session is idle", async () => {
		vi.useFakeTimers();
		const conversationDir = await mkdtemp(join(tmpdir(), "coding-agent-idle-plugin-update-"));
		tempDirs.push(conversationDir);
		const pluginRuntime = createMutablePluginRuntime(undefined);
		const composition = await createCodingAgentRuntimeComposition({
			conversationDir,
			scenario: "project",
			modelRegistry: modelRegistry(),
			initialModel: MODEL,
			initialThinkingLevel: "off",
			enableSubagents: false,
			createPluginRuntime: () => pluginRuntime.source,
			createToolEnvironment: () => ({ registrations: [], dispose() {} }),
		});
		compositions.push(composition);

		const session = await composition.createSession({ sessionId: "late-plugin-session" });
		const activeToolEvents: Array<readonly string[]> = [];
		const unsubscribe = session.subscribe((event: SessionEvent) => {
			if (event.type === "active_tools_update") {
				activeToolEvents.push(event.activeToolNames);
			}
		});
		try {
			expect(session.readState().activeToolNames).not.toContain("generate_image");

			pluginRuntime.publish({
				toolContributions: [pluginTool("image-gen", "generate_image", ["conversation", "project"])],
			});
			await vi.advanceTimersByTimeAsync(350);

			expect(session.readState().activeToolNames).toContain("generate_image");
			expect(activeToolEvents.at(-1)).toContain("generate_image");

			pluginRuntime.publish(undefined);
			await vi.advanceTimersByTimeAsync(350);

			expect(session.readState().activeToolNames).not.toContain("generate_image");
			expect(activeToolEvents.at(-1)).not.toContain("generate_image");
		} finally {
			unsubscribe();
		}
	});

	it("refreshes active tools on idle plugin change even after a previous turn completed without that plugin", async () => {
		vi.useFakeTimers();
		const conversationDir = await mkdtemp(join(tmpdir(), "coding-agent-post-turn-plugin-"));
		tempDirs.push(conversationDir);
		const pluginRuntime = createMutablePluginRuntime(undefined);
		const composition = await createCodingAgentRuntimeComposition({
			conversationDir,
			scenario: "project",
			modelRegistry: modelRegistry(),
			initialModel: MODEL,
			initialThinkingLevel: "off",
			enableSubagents: false,
			createPluginRuntime: () => pluginRuntime.source,
			createToolEnvironment: () => ({ registrations: [], dispose() {} }),
			streamFn: () => new RecordedAssistantStream(assistantMessage("done")),
		});
		compositions.push(composition);

		const session = await composition.createSession({ sessionId: "post-turn-session" });
		const activeToolEvents: Array<readonly string[]> = [];
		const unsubscribe = session.subscribe((event: SessionEvent) => {
			if (event.type === "active_tools_update") {
				activeToolEvents.push(event.activeToolNames);
			}
		});
		try {
			await session.prompt({ text: "hello" });
			expect(session.readState().activeToolNames).not.toContain("generate_image");

			pluginRuntime.publish({
				toolContributions: [pluginTool("image-gen", "generate_image", ["project"])],
			});
			await vi.advanceTimersByTimeAsync(350);

			expect(session.readState().activeToolNames).toContain("generate_image");
			expect(activeToolEvents.at(-1)).toContain("generate_image");
		} finally {
			unsubscribe();
		}
	});
});
