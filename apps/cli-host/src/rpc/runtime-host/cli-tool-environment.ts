import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	type CodingAgentSessionExecutionEnvironmentFactory,
	type CodingAgentToolEnvironmentFactory,
	createCodingAgentEditPathPolicy,
	createCodingAgentSessionCommandEnvironment,
	createCodingAgentWritePathPolicy,
} from "@tengen/coding-agent/composition";
import { CONFIG_DIR_NAME, getKnowledgeDir, getUserSkillsDir } from "@tengen/coding-agent/config";
import { CODING_AGENT_READ_TOOL_OPTIONS } from "@tengen/coding-agent/host";
import type { SettingsRuntime } from "@tengen/coding-agent/settings";
import {
	createNodeFileReadSession,
	createNodeFileToolRegistrations,
	createNodeHostCodingToolEnvironment,
	createNodeHostSessionCommandEnvironment,
	createNodePathBoundaryClassifier,
	createNodeSandboxCodingToolEnvironment,
	createNodeShellEnvironment,
	resolveNodeShell,
	resolveNodeShellCommandPrefix,
} from "@tengen/runtime-node/coding";
import { clearSessionGrants } from "@tengen/runtime-node/sandbox";
import { createCliBackgroundTaskStorage, resolveCliSessionReadOnlyRoots } from "../cli-session-artifacts.js";

export interface CliCodingAgentToolEnvironmentOptions {
	readonly agentDir: string;
	readonly settings: SettingsRuntime;
}

/** CLI Composition Root selection of Coding Agent's Node tool implementations. */
export function createCliCodingAgentToolEnvironmentFactory(
	options: CliCodingAgentToolEnvironmentOptions,
): CodingAgentToolEnvironmentFactory {
	return (context) => {
		const host = createCliNodeToolHost(context.cwd, context.agentDir, options);
		return createNodeHostCodingToolEnvironment({
			cwd: context.cwd,
			toolsDirectory: host.toolsDirectory,
			resolveShell: host.resolveShell,
			environment: host.environment,
			protectedDirectories: host.protectedCommandDirectories,
			editPathPolicy: host.editPathPolicy,
			writePathPolicy: host.writePathPolicy,
			configurationSource: context.configurationSource,
			readOptions: CODING_AGENT_READ_TOOL_OPTIONS,
		});
	};
}

/** CLI Composition Root selection of Session-local command and sandbox implementations. */
export function createCliCodingAgentSessionExecutionEnvironmentFactory(
	options: CliCodingAgentToolEnvironmentOptions,
): CodingAgentSessionExecutionEnvironmentFactory {
	return (context) => {
		const host = createCliNodeToolHost(context.cwd, context.agentDir, options);
		const command = createNodeHostSessionCommandEnvironment({
			enableBackgroundTasks: context.enableBackgroundTasks,
			sessionId: context.sessionId,
			readSessionId: context.readSessionId,
			cwd: context.cwd,
			resolveShell: host.resolveShell,
			environment: host.environment,
			get sessionEnvironment() {
				return createCodingAgentSessionCommandEnvironment(
					context.readSessionId?.() ?? context.sessionId,
					context.env,
				);
			},
			protectedDirectories: host.protectedCommandDirectories,
			taskStore: createCliBackgroundTaskStorage(host.agentDir).forSession(context.sessionId, context.readSessionId),
		});
		const readSession = createNodeFileReadSession(context);
		return {
			registrations: [
				...createNodeFileToolRegistrations({
					readSession,
					cwd: context.cwd,
					editPathPolicy: host.editPathPolicy,
					writePathPolicy: host.writePathPolicy,
					configurationSource: context.configurationSource,
					readOptions: CODING_AGENT_READ_TOOL_OPTIONS,
				}),
				...command.registrations,
			],
			backgroundService: command.backgroundService,
			sandbox: {
				createToolSet: (sandboxOptions) =>
					createNodeSandboxCodingToolEnvironment({
						...sandboxOptions,
						readSession,
						cwd: context.cwd,
						resolveShell: () => host.resolveShell(true),
						environment: command.commandEnvironment,
						commandSession: command.commandSession,
						protectedDirectories: host.protectedCommandDirectories,
						editPathPolicy: host.editPathPolicy,
						writePathPolicy: host.writePathPolicy,
						configurationSource: context.configurationSource,
						readOptions: CODING_AGENT_READ_TOOL_OPTIONS,
						get sessionReadOnlyRoots() {
							return resolveCliSessionReadOnlyRoots(
								host.agentDir,
								context.readSessionId?.() ?? context.sessionId,
							);
						},
					}),
			},
			dispose() {
				readSession.dispose();
				// 独立子宿主不一定另有 RuntimeHost 授权存储，不能让许可随同名会话复活。
				clearSessionGrants(context.readSessionId?.() ?? context.sessionId);
				command.dispose();
			},
		};
	};
}

function createCliNodeToolHost(
	cwd: string,
	configuredAgentDir: string | undefined,
	options: CliCodingAgentToolEnvironmentOptions,
) {
	if (/^ssh:\/\//i.test(cwd)) throw new Error("CLI does not support SSH workspaces");
	const agentDir = configuredAgentDir ?? options.agentDir;
	const settingsPath = join(agentDir, "settings.json");
	const toolsDirectory = join(agentDir, "bin");
	const protectedCommandDirectories = [
		resolve(agentDir, "skills"),
		resolve(getUserSkillsDir()),
		resolve(cwd, CONFIG_DIR_NAME, "skills"),
	];
	const pathClassifier = createNodePathBoundaryClassifier({
		readOnlyDirectories: [
			...protectedCommandDirectories,
			resolve(homedir(), ".agents", "skills"),
			resolve(cwd, ".agents", "skills"),
		],
		managedDirectory: join(getKnowledgeDir(), "wiki"),
	});
	const boundaries = {
		isProtectedSkillPath: pathClassifier.isReadOnlyPath,
		isKnowledgeWikiPath: pathClassifier.isManagedPath,
	};
	const resolveShell = (sandbox = false) => {
		// Only user settings may add command text or select an executable inside the sandbox.
		const global = options.settings.getGlobalSettings();
		const shell = resolveNodeShell({
			sandbox,
			customShellPath: sandbox ? global.shellPath : options.settings.getShellPath(),
			settingsPath,
		});
		return {
			...shell,
			commandPrefix: resolveNodeShellCommandPrefix(shell.executable, global.shellCommandPrefix),
		};
	};

	return {
		agentDir,
		toolsDirectory,
		resolveShell,
		environment: () => createNodeShellEnvironment(toolsDirectory),
		protectedCommandDirectories,
		editPathPolicy: createCodingAgentEditPathPolicy(boundaries),
		writePathPolicy: createCodingAgentWritePathPolicy(boundaries),
	};
}
