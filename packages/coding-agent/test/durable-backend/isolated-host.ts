import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Api, Model, StreamFunction } from "@tengen/ai";
import { RuntimeHost, RuntimeModel } from "@tengen/runtime-core";
import { SessionExtensionFunctionRegistry } from "@tengen/runtime-core/session-extensions";
import { nodeSandboxGrantStore } from "@tengen/runtime-node/sandbox";
import { createDurableSessionBackend, type DurableHostBinding, readDurableHistory } from "@tengen/runtime-pi-durable";
import type { CodingAgentSessionExecutionEnvironmentFactory } from "../../src/composition/contracts/index.js";
import { bindCodingAgentReadSession } from "../../src/composition/read-session-binding.js";
import { createCodingAgentRuntimeHostSessionConfig } from "../../src/composition/runtime-host-session-config.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../../src/host/tool-environment/node/node-session-execution-environment.js";

export const model: Model<Api> = {
	id: "fixed",
	name: "Fixed",
	api: "openai-responses",
	provider: "offline",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 1024,
};

function recordedModel() {
	return new RuntimeModel({
		initialModel: model,
		initialThinkingLevel: "off",
		catalog: {
			refresh() {},
			listAvailable: () => [model],
			find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
		},
		credentials: {
			resolve: async () => "isolated-test-credential",
			refreshAuth: async () => {
				throw new Error("Unexpected authentication refresh");
			},
		},
	});
}

/** 重开只复用隔离目录、外部审批端和模型脚本，不复用旧 Host 或执行资源。 */
export async function isolatedHost(stream: StreamFunction) {
	const root = await mkdtemp(join(import.meta.dirname, ".durable-"));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	const directory = join(root, "sessions");
	const sessionId = "baseline";
	const functions = new SessionExtensionFunctionRegistry();
	let active: RuntimeHost | undefined;
	async function close() {
		await active?.close();
		active = undefined;
	}
	async function dispose() {
		try {
			await close();
		} finally {
			functions.close();
			await rm(root, { recursive: true, force: true });
		}
	}
	try {
		for (const path of [workspace, agentDir, directory]) await mkdir(path);
	} catch (error) {
		await dispose();
		throw error;
	}
	async function open(
		options: {
			sessionPath?: string;
			agentId?: string;
			extend?: (model: RuntimeModel) => Partial<DurableHostBinding>;
			createSessionExecutionEnvironment?: CodingAgentSessionExecutionEnvironmentFactory;
		} = {},
	) {
		if (active) throw new Error("Close the previous host first");
		const host = new RuntimeHost({
			sandboxGrantStore: nodeSandboxGrantStore,
			sessionBackend: createDurableSessionBackend({
				directory,
				async bind(request) {
					const binding = await bindCodingAgentReadSession(request, {
						cwd: workspace,
						createSessionExecutionEnvironment:
							options.createSessionExecutionEnvironment ?? createCodingAgentNodeSessionExecutionEnvironment,
						sessionExtensionFunctions: functions,
					});
					const runtime = recordedModel();
					return {
						...binding,
						revision: "sandbox-read:offline/fixed:v1",
						model: runtime,
						stream,
						...options.extend?.(runtime),
					};
				},
			}),
		});
		active = host;
		try {
			const session = await host.createConversation(
				createCodingAgentRuntimeHostSessionConfig(
					{ agentId: options.agentId ?? "coding-agent" },
					{ sessionId, cwd: workspace, includeAgentSkills: false, executionMode: "sandbox" },
					{ agentDir, sessionPath: options.sessionPath },
				),
			);
			const sessionPath = session.sessionPath;
			if (!sessionPath) throw new Error("Expected a disk-backed Durable session");
			return { host, session, sessionPath };
		} catch (error) {
			await close();
			throw error;
		}
	}
	return {
		workspace,
		sessionId,
		functions,
		open,
		close,
		dispose,
		readOffline: (path: string) => readDurableHistory(directory, sessionId, path),
	};
}
