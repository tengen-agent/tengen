import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type CodingAgentSessionExecutionEnvironmentContext,
	type CodingAgentSessionExecutionEnvironmentFactory,
	type CodingAgentToolEnvironmentFactory,
	createCodingAgentEditPathPolicy,
	createCodingAgentSessionCommandEnvironment,
	createCodingAgentWritePathPolicy,
} from "@tengen/coding-agent/composition";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getKnowledgeDir,
	getTengenHomePath,
	getUserSkillsDir,
} from "@tengen/coding-agent/config";
import { CODING_AGENT_READ_TOOL_OPTIONS } from "@tengen/coding-agent/host";
import { SettingsRuntime } from "@tengen/coding-agent/settings";
import {
	createNodeDetachedProcessRegistry,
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
import { NodeScopedTextStorage, resolveSessionArtifactDirectory } from "@tengen/runtime-node/host";
import { clearSessionGrants, isDeniedSandboxPath, isPathInsideRoot } from "@tengen/runtime-node/sandbox";
import { createSshCodingToolEnvironment, createSshPathPolicies } from "@tengen/runtime-ssh";
import { parseProjectLocation } from "@tengen/ssh-transport";
import { resolveProjectSettingsPath } from "./project-settings-path.js";
import { createDesktopBackgroundTaskStorage, resolveDesktopSessionReadOnlyRoots } from "./result-artifact-runtime.js";
import { resolveDesktopSshConnection } from "./ssh-connection-resolver.js";

const DETACHED_PROCESSES_FILE = "detached-processes.v1.json";

/**
 * Desktop Composition Root selection of Coding Agent's tool implementations.
 *
 * 远程项目（cwd 是 `ssh://<hostId>/<路径>`）换成 SSH 实现，工具逻辑仍是同一份；
 * 传进去的是解析出来的远端绝对路径，而不是 URI——工具内部所有相对路径解析都基于它。
 */
export const createDesktopCodingAgentToolEnvironment: CodingAgentToolEnvironmentFactory = (context) => {
	const location = parseProjectLocation(context.cwd);
	if (location.kind === "ssh") {
		const policies = createSshPathPolicies(location.remotePath);
		return createSshCodingToolEnvironment({
			connection: resolveDesktopSshConnection(location.hostId),
			remoteCwd: location.remotePath,
			editPathPolicy: policies.editPathPolicy,
			writePathPolicy: policies.writePathPolicy,
			readOptions: CODING_AGENT_READ_TOOL_OPTIONS,
			...remoteLocalReads(context.agentDir),
		});
	}
	const host = createDesktopNodeToolHost(context.cwd, context.agentDir);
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

/**
 * Desktop Composition Root selection of Session-local command and sandbox implementations.
 *
 * 远程项目没有可用的沙箱：seatbelt 与 bubblewrap 都是本机进程语义，对远端命令不起
 * 任何作用。这里返回与工具环境同一套 SSH 实现并且**不提供** sandbox，宁可让上层在
 * 需要沙箱时失败，也不给出一个名义上开着、实际不设防的沙箱。
 */
export const createDesktopCodingAgentSessionExecutionEnvironment: CodingAgentSessionExecutionEnvironmentFactory = (
	context,
) => {
	const location = parseProjectLocation(context.cwd);
	if (location.kind === "ssh") {
		const policies = createSshPathPolicies(location.remotePath);
		const environment = createSshCodingToolEnvironment({
			enableBackgroundTasks: context.enableBackgroundTasks,
			sessionId: context.sessionId,
			readSessionId: context.readSessionId,
			connection: resolveDesktopSshConnection(location.hostId),
			remoteCwd: location.remotePath,
			editPathPolicy: policies.editPathPolicy,
			writePathPolicy: policies.writePathPolicy,
			readOptions: CODING_AGENT_READ_TOOL_OPTIONS,
			...remoteLocalReads(context.agentDir, context),
			onFileMutated: context.onFileMutated,
			backgroundTaskStore: createDesktopBackgroundTaskStorage(context.agentDir ?? getAgentDir()).forSession(
				context.sessionId,
				context.readSessionId,
			),
		});
		return {
			registrations: environment.registrations,
			backgroundService: environment.backgroundService,
			// 返回一个不提供工具集的沙箱，而不是假装沙箱存在：本机的 seatbelt/bubblewrap
			// 对远端命令毫无作用，给出「名义上开着、实际不设防」的沙箱比明确没有更危险。
			sandbox: { createToolSet: () => undefined },
			dispose: () => environment.dispose(),
		};
	}
	const host = createDesktopNodeToolHost(context.cwd, context.agentDir);
	const command = createNodeHostSessionCommandEnvironment({
		enableBackgroundTasks: context.enableBackgroundTasks,
		sessionId: context.sessionId,
		readSessionId: context.readSessionId,
		cwd: context.cwd,
		resolveShell: host.resolveShell,
		environment: host.environment,
		get sessionEnvironment() {
			return createCodingAgentSessionCommandEnvironment(context.readSessionId?.() ?? context.sessionId, context.env);
		},
		protectedDirectories: host.protectedCommandDirectories,
		// 命令留在后台的进程（`&`、`nohup`）被收编成后台任务；记在 Tengen 主目录里，重开这个会话还能看到、能停止。
		detachedProcessRegistry: createNodeDetachedProcessRegistry({
			filePath: join(getTengenHomePath(), DETACHED_PROCESSES_FILE),
			readSessionId: context.readSessionId,
			sessionId: context.sessionId,
		}),
		// 后台任务的输出与快照记在 agentDir 里，重开 Tengen 后继续对话，模型仍能按原任务 id 读取。
		taskStore: createDesktopBackgroundTaskStorage(host.agentDir).forSession(context.sessionId, context.readSessionId),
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
				onFileMutated: context.onFileMutated,
			}),
			...command.registrations,
		],
		backgroundService: command.backgroundService,
		sandbox: {
			createToolSet: (options) =>
				createNodeSandboxCodingToolEnvironment({
					...options,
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
					onFileMutated: context.onFileMutated,
					get sessionReadOnlyRoots() {
						return resolveDesktopSessionReadOnlyRoots(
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

function createDesktopNodeToolHost(cwd: string, configuredAgentDir?: string) {
	const agentDir = configuredAgentDir ?? getAgentDir();
	const settingsPath = join(agentDir, "settings.json");
	const toolsDirectory = join(agentDir, "bin");
	const settings = SettingsRuntime.fromStorage(
		new NodeScopedTextStorage({
			global: settingsPath,
			project: resolveProjectSettingsPath(cwd, agentDir),
		}),
	);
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
		const global = settings.getGlobalSettings();
		const shell = resolveNodeShell({
			sandbox,
			customShellPath: sandbox ? global.shellPath : settings.getShellPath(),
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

// 旧消息保存的是绝对路径，仍须认出本机地址；路由命中不代表整个目录可读。
function remoteLocalReads(configuredAgentDir?: string, context?: CodingAgentSessionExecutionEnvironmentContext) {
	const home = getTengenHomePath();
	const agent = configuredAgentDir ?? getAgentDir();
	const temp = tmpdir();
	const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
	const skills = [getUserSkillsDir(), join(agent, "skills")];
	if (resources) skills.push(join(resources, "system-skills"));
	const attachments = [join(home, "image-cache"), join(home, "pasted-text")];
	const plugins = [join(home, "plugins")];
	if (resources) plugins.push(join(resources, "system-plugins"));
	return {
		localReadRoots: [home, agent, temp, ...(resources ? [resources] : [])],
		confirmLocalRead: context?.confirmLocalRead,
		localReadPolicy(path: string, id: string): "allow" | "deny" | "confirm" {
			const inside = (root: string) => isPathInsideRoot(path, root);
			if (skills.some(inside)) return "allow";
			if (!context) return "deny";
			if (plugins.some(inside)) return context.readPluginSkillRoots?.().some(inside) ? "allow" : "deny";
			if (
				resolveDesktopSessionReadOnlyRoots(agent, id).some(inside) ||
				inside(resolveSessionArtifactDirectory(join(agent, "mcp-results"), id))
			)
				return "allow";
			if (inside(agent) || isDeniedSandboxPath(path)) return "deny";
			if (attachments.some(inside)) {
				const owned =
					/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(id) && attachments.some((root) => inside(join(root, id)));
				return owned ? "allow" : "confirm";
			}
			if (inside(home) || (resources && inside(resources))) return "deny";
			return inside(temp) ? "confirm" : "deny";
		},
	};
}
