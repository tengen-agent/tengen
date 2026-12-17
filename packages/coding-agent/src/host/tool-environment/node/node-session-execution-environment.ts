import {
	createNodeFileReadSession,
	createNodeFileToolRegistrations,
	createNodeHostSessionCommandEnvironment,
	createNodeSandboxCodingToolEnvironment,
} from "@tengen/runtime-node/coding";
import type {
	CodingAgentSessionExecutionEnvironment,
	CodingAgentSessionExecutionEnvironmentContext,
} from "../../../composition/contracts/session-execution-environment.js";
import { createCodingAgentSessionCommandEnvironment } from "../../../composition/session-command-environment.js";
import { createCodingAgentEditPathPolicy } from "../../../tool-policy/path/edit-path-policy.js";
import { createCodingAgentWritePathPolicy } from "../../../tool-policy/path/write-path-policy.js";
import { getShellEnv, resolveHostCommandShell } from "../../command-execution/shell-runtime.js";
import { createCodingAgentNodePathPolicy } from "./node-path-policy.js";

/** @deprecated Node SDK compatibility composition; application hosts must select their own platform environment. */
export function createCodingAgentNodeSessionExecutionEnvironment(
	context: CodingAgentSessionExecutionEnvironmentContext,
): CodingAgentSessionExecutionEnvironment {
	const pathPolicy = createCodingAgentNodePathPolicy(context.cwd);
	const resolveShell = resolveHostCommandShell;
	const command = createNodeHostSessionCommandEnvironment({
		cwd: context.cwd,
		resolveShell,
		environment: getShellEnv,
		sessionEnvironment: createCodingAgentSessionCommandEnvironment(context.sessionId, context.env),
		protectedDirectories: pathPolicy.protectedCommandDirectories,
	});
	const readSession = createNodeFileReadSession({
		cwd: context.cwd,
		sessionId: context.sessionId,
		readSessionId: context.readSessionId,
	});
	return {
		registrations: [
			...createNodeFileToolRegistrations({
				readSession,
				cwd: context.cwd,
				editPathPolicy: createCodingAgentEditPathPolicy(pathPolicy.boundaries),
				writePathPolicy: createCodingAgentWritePathPolicy(pathPolicy.boundaries),
				configurationSource: context.configurationSource,
				onFileMutated: context.onFileMutated,
			}),
			...command.registrations,
		],
		backgroundService: command.backgroundService,
		sandbox: {
			createToolSet: (options) =>
				createNodeSandboxCodingToolEnvironment({
					readSession,
					...options,
					cwd: context.cwd,
					resolveShell: () => resolveHostCommandShell(true),
					environment: command.commandEnvironment,
					protectedDirectories: pathPolicy.protectedCommandDirectories,
					editPathPolicy: createCodingAgentEditPathPolicy(pathPolicy.boundaries),
					writePathPolicy: createCodingAgentWritePathPolicy(pathPolicy.boundaries),
					configurationSource: context.configurationSource,
					onFileMutated: context.onFileMutated,
				}),
		},
		dispose() {
			readSession.dispose();
			command.dispose();
		},
	};
}
