import { mkdirSync } from "node:fs";
import type { RuntimeConfigurationSnapshotSource } from "@tengen/runtime-core/configuration";
import type { CodingToolFileMutationListener, CodingToolRegistration } from "@tengen/runtime-tools";
import { createNodeSandboxHost, type NodeSandboxHost, type NodeSandboxHostOptions } from "../../sandbox/index.js";
import { resolveSupportedPlatform } from "../../sandbox/node-sandbox-host.js";
import { createForegroundCommandToolExecutor } from "../shared/foreground-command-executor.js";
import { createLocalMutationHost } from "../shared/local-file-mutation.js";
import { createBashToolRegistration } from "../tools/bash/index.js";
import { createEditToolRegistration, type EditPathPolicy } from "../tools/edit/index.js";
import { createReadToolRegistration, type NodeFileReadSession, type ReadToolOptions } from "../tools/read/index.js";
import { createShellToolRegistration } from "../tools/shell/index.js";
import { createTreePreparation } from "../tools/tree/tree-access.js";
import { createWriteToolRegistration, type WritePathPolicy } from "../tools/write/index.js";
import { resolveNodeCommandToolName } from "./node-shell.js";
import { getNodeTengenDesktopCommandPort } from "./tengen-desktop-command-port.js";

export interface NodeSandboxCodingToolEnvironmentOptions extends NodeSandboxHostOptions {
	readonly readSession?: NodeFileReadSession;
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
			readonly prepareTree: ReturnType<typeof createTreePreparation>;
			readonly prepareWrite: ReturnType<typeof createLocalMutationHost>["prepareWrite"];
		};
}

/** Creates the concrete Node tools that may be exposed by a Session sandbox policy. */
export function createNodeSandboxCodingToolEnvironment(
	options: NodeSandboxCodingToolEnvironmentOptions,
): NodeSandboxCodingToolEnvironment | undefined {
	if (resolveSupportedPlatform(options.platform ?? process.platform)) ensureDirectories(options.sessionReadOnlyRoots);
	const hostServices = createNodeSandboxHost(options);
	if (!hostServices) return undefined;
	const shell = options.resolveShell?.();
	const mutations = createLocalMutationHost(options.cwd, options.readSession, true);
	const executor = createForegroundCommandToolExecutor({
		// Windows resolves its prefix at the process boundary (including its default encoding).
		commandPrefix: hostServices.platform === "win32" ? undefined : shell?.commandPrefix,
		operations: hostServices.commandOperations,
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
