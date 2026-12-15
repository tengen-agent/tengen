import { createNodeCommandToolEnvironment, type NodeCommandToolEnvironment } from "../node-tool-environment.js";
import type { BackgroundCommandTaskStore, DetachedProcessRegistry } from "../shared/background-command-host.js";
import type { ForegroundCommandOperations } from "../shared/foreground-command-executor.js";
import {
	createNodeBackgroundCommandHost,
	createNodeForegroundCommandHost,
	type NodeShellCommand,
} from "./local-command-host.js";
import { resolveNodeCommandToolName } from "./node-shell.js";

export interface NodeHostSessionCommandEnvironmentOptions {
	readonly cwd: string;
	readonly resolveShell: () => NodeShellCommand;
	readonly environment?: () => Readonly<Record<string, string | undefined>>;
	readonly sessionEnvironment?: Readonly<Record<string, string>>;
	readonly protectedDirectories?: readonly string[];
	readonly normalizeOutput?: (value: string) => string;
	/** Lets processes a command left running reappear in this session after a host restart. */
	readonly detachedProcessRegistry?: DetachedProcessRegistry;
	/** Keeps this Session's background task output and snapshots readable after a host restart. */
	readonly taskStore?: BackgroundCommandTaskStore;
}

export interface NodeHostSessionCommandEnvironment extends NodeCommandToolEnvironment {
	readonly backgroundService: NonNullable<NodeCommandToolEnvironment["backgroundService"]>;
	readonly commandEnvironment: () => Readonly<Record<string, string | undefined>>;
	readonly commandOperations: ForegroundCommandOperations;
	readonly protectedDirectories?: readonly string[];
}

/** Node process implementation for one Session's command tools and background task lifecycle. */
export function createNodeHostSessionCommandEnvironment(
	options: NodeHostSessionCommandEnvironmentOptions,
): NodeHostSessionCommandEnvironment {
	const commandToolName = resolveNodeCommandToolName(options.resolveShell().executable);
	const readBaseEnvironment = options.environment ?? (() => process.env);
	const commandEnvironment = () => ({ ...readBaseEnvironment(), ...options.sessionEnvironment });
	const foregroundCommand = createNodeForegroundCommandHost({
		resolveShell: options.resolveShell,
		environment: commandEnvironment,
		protectedDirectories: options.protectedDirectories,
	});
	const environment = createNodeCommandToolEnvironment({
		cwd: options.cwd,
		commandToolName,
		foregroundCommand,
		backgroundCommandHost: createNodeBackgroundCommandHost({
			resolveShell: options.resolveShell,
			normalizeOutput: options.normalizeOutput,
			detachedProcessRegistry: options.detachedProcessRegistry,
			taskStore: options.taskStore,
		}),
	});
	if (!environment.backgroundService) {
		throw new Error("Node Session command environment requires a background command service");
	}
	return {
		...environment,
		backgroundService: environment.backgroundService,
		commandEnvironment,
		commandOperations: foregroundCommand.operations,
		protectedDirectories: options.protectedDirectories,
	};
}
