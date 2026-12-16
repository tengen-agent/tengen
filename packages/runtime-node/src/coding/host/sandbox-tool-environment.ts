import { mkdirSync } from "node:fs";
import type { RuntimeConfigurationSnapshotSource } from "@tengen/runtime-core/configuration";
import type { CodingToolFileMutationListener, CodingToolRegistration } from "@tengen/runtime-tools";
import { createNodeSandboxHost, type NodeSandboxHost, type NodeSandboxHostOptions } from "../../sandbox/index.js";
import { createForegroundCommandToolExecutor } from "../shared/foreground-command-executor.js";
import { createBashToolRegistration } from "../tools/bash/index.js";
import { createEditToolRegistration, type EditPathPolicy } from "../tools/edit/index.js";
import { createReadToolRegistration, type ReadToolOptions } from "../tools/read/index.js";
import { createShellToolRegistration } from "../tools/shell/index.js";
import { createWriteToolRegistration, type WritePathPolicy } from "../tools/write/index.js";
import { resolveNodeCommandToolName } from "./node-shell.js";

export interface NodeSandboxCodingToolEnvironmentOptions extends NodeSandboxHostOptions {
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
	readonly hostServices: NodeSandboxHost;
}

/** Creates the concrete Node tools that may be exposed by a Session sandbox policy. */
export function createNodeSandboxCodingToolEnvironment(
	options: NodeSandboxCodingToolEnvironmentOptions,
): NodeSandboxCodingToolEnvironment | undefined {
	const hostServices = createNodeSandboxHost(options);
	if (!hostServices) return undefined;
	ensureDirectories(options.sessionReadOnlyRoots);
	const shell = options.resolveShell?.();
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
			configurationSource: options.configurationSource,
		}),
		write: createWriteToolRegistration(options.cwd, {
			pathPolicy: options.writePathPolicy,
			onFileMutated: options.onFileMutated,
		}),
		edit: createEditToolRegistration(options.cwd, {
			pathPolicy: options.editPathPolicy,
			onFileMutated: options.onFileMutated,
		}),
		command,
		hostServices,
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
