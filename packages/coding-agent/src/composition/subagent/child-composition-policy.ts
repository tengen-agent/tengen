import { RetryableCleanup, RuntimeHost } from "@tengen/runtime-core";
import type { McpRuntimeToolView } from "@tengen/runtime-mcp";
import type { CodingAgentPromptResourceSource } from "../../runtime-contracts/index.js";
import type {
	CodingAgentRuntimeComposition,
	CodingAgentRuntimeCompositionOptions,
	CodingAgentSubagentSkillPolicy,
} from "../contracts/index.js";
import { createCodingAgentRuntimeHostSessionConfig } from "../runtime-host-session-config.js";
import type {
	CodingAgentSubagentChildComposition,
	CodingAgentSubagentChildCompositionRequest,
} from "./session-assembly.js";

export type CodingAgentChildRuntimeCompositionFactory = (
	options: CodingAgentRuntimeCompositionOptions,
	inheritedMcpView: McpRuntimeToolView,
) => Promise<CodingAgentRuntimeComposition>;

export interface CodingAgentChildCompositionFactoryOptions {
	readonly parentOptions: CodingAgentRuntimeCompositionOptions;
	readonly createComposition: CodingAgentChildRuntimeCompositionFactory;
}

/** 将父 Composition 投影为隔离的单层 Child Composition。 */
export function createCodingAgentChildCompositionFactory(
	options: CodingAgentChildCompositionFactoryOptions,
): (request: CodingAgentSubagentChildCompositionRequest) => Promise<CodingAgentSubagentChildComposition> {
	return async (request) => {
		const childComposition = await options.createComposition(
			createChildCompositionOptions(options.parentOptions, request),
			request.inheritedMcpView,
		);
		const runtimeHost = new RuntimeHost({
			sessionBackend: childComposition.runtimeHostBackend,
			observationPublisher: childComposition.observations.publisher(),
			// 正常入口显式继承父会话的模式；遗漏时不得自行提升为完全访问。
			getDefaultExecutionMode: () => "sandbox",
		});
		const createSession = async (
			childOptions: Parameters<CodingAgentSubagentChildComposition["createSession"]>[0],
			resume: boolean,
		) => {
			const created = await runtimeHost.createSession(
				createCodingAgentRuntimeHostSessionConfig(
					childComposition.agentRuntime,
					{
						...childOptions,
						scenario: childComposition.scenario,
					},
					{
						...(resume ? { sessionPath: childOptions.sessionId } : {}),
					},
				),
			);
			return runtimeHost.getSessionView(created.sessionId);
		};
		return {
			createSession: (childOptions) => createSession(childOptions, false),
			async tryInject(session, text) {
				// 原子提交到本轮的 steering 队列；到终态仍可撤回则交由调度器续做。
				const result = await runtimeHost.queuePromptIfRunning(session.sessionId, {
					text,
					streamingBehavior: "steer",
				});
				if (result.status === "idle") return false;
				const id = result.id;
				if (!id) throw new Error("Missing steering receipt");
				return new Promise<boolean>((resolve, reject) => {
					const settle = () => {
						unsubscribe();
						void runtimeHost
							.removeQueuedMessageAsync(session.sessionId, id)
							.then((removed) => resolve(!removed), reject);
					};
					const unsubscribe = session.subscribe((event) => {
						if (event.type === "queue.changed" && !event.entries.some((entry) => entry.id === id)) {
							unsubscribe();
							resolve(true);
						}
						if (event.type === "session.lifecycle" && (event.phase === "agent_end" || event.phase === "aborted"))
							settle();
					});
					if (!session.readState().isStreaming) settle();
				});
			},
			resumeSession: (childOptions) => createSession(childOptions, true),
			appendSessionContext: (sessionId, records) => childComposition.appendSessionContext(sessionId, records),
			deliverSessionContext: (sessionId, records) => childComposition.deliverSessionContext(sessionId, records),
			dispose: () => disposeChildComposition(runtimeHost, childComposition),
		};
	};
}

async function disposeChildComposition(
	runtimeHost: RuntimeHost,
	composition: CodingAgentRuntimeComposition,
): Promise<void> {
	const cleanup = new RetryableCleanup();
	cleanup.add({ id: "runtime-host", phase: 0, cleanup: () => runtimeHost.close() });
	cleanup.add({ id: "composition", phase: 1, cleanup: () => composition.dispose() });
	await cleanup.run("Coding Agent child composition disposal failed");
}

function createChildCompositionOptions(
	parent: CodingAgentRuntimeCompositionOptions,
	request: CodingAgentSubagentChildCompositionRequest,
): CodingAgentRuntimeCompositionOptions {
	const {
		mcpSource: _mcpSource,
		createPluginMcpRuntime: _createPluginMcpRuntime,
		extensionTools: _extensionTools,
		runtimeHostRetrySettings: _runtimeHostRetrySettings,
		...inheritedOptions
	} = parent;
	// 只转交由宿主注册且本次明确授权的浏览器，不复制其他扩展。
	const browser =
		request.activation.mode === "explicit" && request.activation.toolNames.includes("builtin_browser")
			? _extensionTools
					?.map((source) => source.tools.get("builtin_browser"))
					.find((entry) => entry?.extensionPath === "desktop:builtin-browser")
			: undefined;
	const promptResourceSource = parent.promptResourceSource
		? applySkillPolicy(parent.promptResourceSource, request.skillPolicy)
		: undefined;
	const createPromptRuntimeSources = parent.createPromptRuntimeSources
		? async (context: Parameters<NonNullable<typeof parent.createPromptRuntimeSources>>[0]) => {
				const sources = await parent.createPromptRuntimeSources!(context);
				return {
					...sources,
					resourceSource: applySkillPolicy(sources.resourceSource, request.skillPolicy),
				};
			}
		: undefined;
	return {
		...inheritedOptions,
		...(browser ? { extensionTools: [{ tools: new Map([["builtin_browser", browser]]) }] } : {}),
		promptResourceSource,
		createPromptRuntimeSources,
		conversationDir: request.conversationDir,
		initialModel: request.initialModel,
		initialThinkingLevel: request.initialThinkingLevel,
		cwd: request.cwd,
		activation: request.activation,
		enableSubagents: false,
	};
}

function applySkillPolicy(
	source: CodingAgentPromptResourceSource,
	policy: CodingAgentSubagentSkillPolicy,
): CodingAgentPromptResourceSource {
	if (policy.mode === "inherit") return source;
	const allowedNames = policy.mode === "allow" ? new Set(policy.names) : undefined;
	return {
		getAgentsFiles: () => source.getAgentsFiles(),
		getAppendSystemPrompt: () => source.getAppendSystemPrompt(),
		getSkills: () => {
			const result = source.getSkills();
			return {
				...result,
				skills: allowedNames ? result.skills.filter(({ name }) => allowedNames.has(name)) : [],
			};
		},
		getSystemPrompt: () => source.getSystemPrompt(),
		refreshContextResourcesIfChanged: (signal) => source.refreshContextResourcesIfChanged(signal),
		refreshSkillsIfChanged: (signal) => source.refreshSkillsIfChanged(signal),
		setRuntimeSkillPaths: (paths, signal) => source.setRuntimeSkillPaths(paths, signal),
	};
}
