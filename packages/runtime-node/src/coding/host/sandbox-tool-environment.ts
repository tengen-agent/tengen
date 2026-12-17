import { mkdirSync } from "node:fs";
import type { RuntimeConfigurationSnapshotSource } from "@tengen/runtime-core/configuration";
import type { CodingToolFileMutationListener, CodingToolRegistration } from "@tengen/runtime-tools";
import { createNodeSandboxHost, type NodeSandboxHost, type NodeSandboxHostOptions } from "../../sandbox/index.js";
import { resolveSupportedPlatform } from "../../sandbox/node-sandbox-host.js";
import type { NodeCommandSession } from "../shared/command-session.js";
import { createForegroundCommandToolExecutor } from "../shared/foreground-command-executor.js";
import { createLocalMutationHost } from "../shared/local-file-mutation.js";
import { createBashToolRegistration } from "../tools/bash/index.js";
import { createEditToolRegistration, type EditPathPolicy } from "../tools/edit/index.js";
import { createReadToolRegistration, type NodeFileReadSession, type ReadToolOptions } from "../tools/read/index.js";
import { createShellToolRegistration } from "../tools/shell/index.js";
import { createTreePreparation } from "../tools/tree/tree-access.js";
import { createWriteToolRegistration, type WritePathPolicy } from "../tools/write/index.js";
import { getNodeShellCommandPrefix, resolveNodeCommandToolName } from "./node-shell.js";
import { bindSandboxCommand } from "./sandbox-command.js";
import { getNodeTengenDesktopCommandPort } from "./tengen-desktop-command-port.js";

export interface NodeSandboxCodingToolEnvironmentOptions extends NodeSandboxHostOptions {
	readonly readSession?: NodeFileReadSession;
	readonly commandSession?: NodeCommandSession;
	readonly cwd: string;
	readonly environment?: () => Readonly<Record<string, string | undefined>>;
	readonly protectedDirectories?: readonly string[];
	readonly editPathPolicy: EditPathPolicy;
	readonly writePathPolicy: WritePathPolicy;
	readonly configurationSource?: RuntimeConfigurationSnapshotSource;
	readonly readOptions?: Pick<ReadToolOptions, "binaryContentHint" | "preserveFullText">;
	readonly onFileMutated?: CodingToolFileMutationListener;
}

export interface NodeSandboxCodingToolEnvironment {
	readonly read: CodingToolRegistration;
	readonly write: CodingToolRegistration;
	readonly edit: CodingToolRegistration;
	readonly command: CodingToolRegistration;
	readonly hostServices: NodeSandboxHost &
		Partial<Pick<NodeFileReadSession, "prepareRead">> & {
			readonly prepareCommand?: ReturnType<typeof bindSandboxCommand>["prepareCommand"];
			readonly prepareTree: ReturnType<typeof createTreePreparation>;
			readonly prepareWrite: ReturnType<typeof createLocalMutationHost>["prepareWrite"];
		};
}

/** Creates the concrete Node tools that may be exposed by a Session sandbox policy. */
export function createNodeSandboxCodingToolEnvironment(
	options: NodeSandboxCodingToolEnvironmentOptions,
): NodeSandboxCodingToolEnvironment | undefined {
	if (resolveSupportedPlatform(options.platform ?? process.platform)) ensureDirectories(options.sessionReadOnlyRoots);
	const shell = options.resolveShell?.();
	const windows = (options.platform ?? process.platform) === "win32";
	// 受管命令在审批前拼接前缀，不能在 helper 中再拼一次或临时换 shell。
	const managed = !!options.commandSession;
	const commandPrefix = windows
		? managed && shell
			? (shell.commandPrefix ?? getNodeShellCommandPrefix(shell.executable, "win32"))
			: undefined
		: shell?.commandPrefix;
	const hostServices = createNodeSandboxHost({
		...options,
		get sessionReadOnlyRoots() {
			return options.sessionReadOnlyRoots;
		},
		resolveShell: shell ? () => (managed && windows ? { ...shell, commandPrefix: "" } : shell) : undefined,
	});
	if (!hostServices) return undefined;
	const guard = managed ? bindSandboxCommand(hostServices, options.cwd, commandPrefix) : undefined;
	const mutations = createLocalMutationHost(options.cwd, options.readSession, true);
	const executor = createForegroundCommandToolExecutor({
		commandPrefix,
		operations: guard?.commandOperations ?? hostServices.commandOperations,
		commandSession: options.commandSession,
		environment: options.environment,
		protectedDirectories: options.protectedDirectories,
	});
	const command = (
		shell
			? resolveNodeCommandToolName(shell.executable) === "shell"
			: hostServices.platform === "win32"
	)
		? createShellToolRegistration(options.cwd, { executor })
		: createBashToolRegistration(options.cwd, { executor });

	return {
		read: createReadToolRegistration(options.cwd, {
			...options.readOptions,
			...options.readSession?.sandbox,
			desktop: getNodeTengenDesktopCommandPort(),
			configurationSource: options.configurationSource,
		}),
		write: createWriteToolRegistration(options.cwd, {
			bindOperations: mutations.bindOperations,
			pathPolicy: options.writePathPolicy,
			onFileMutated: options.onFileMutated,
		}),
		edit: createEditToolRegistration(options.cwd, {
			bindOperations: mutations.bindOperations,
			pathPolicy: options.editPathPolicy,
			onFileMutated: options.onFileMutated,
		}),
		command,
		hostServices: {
			...hostServices,
			...guard,
			prepareTree: createTreePreparation(options.cwd),
			prepareWrite: mutations.prepareWrite,
			prepareRead: options.readSession?.prepareRead,
		},
	};
}

/** OS 沙箱只能放行或挂载已存在的目录；会话的产物目录可能还没有写过任何文件。 */
function ensureDirectories(directories: readonly string[] | undefined): void {
	for (const directory of directories ?? []) {
		try {
			mkdirSync(directory, { recursive: true });
		} catch (error) {
			console.warn(`Failed to create sandbox read-only directory ${directory}.`, error);
		}
	}
}
