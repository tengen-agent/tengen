import {
	createNodeFileReadSession,
	createNodeFileToolRegistrations,
	createNodeHostSessionCommandEnvironment,
	createNodeSandboxCodingToolEnvironment,
} from "@tengen/runtime-node/coding";
import { clearSessionGrants } from "@tengen/runtime-node/sandbox";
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
		enableBackgroundTasks: context.enableBackgroundTasks,
		sessionId: context.sessionId,
		readSessionId: context.readSessionId,
		cwd: context.cwd,
		resolveShell,
		environment: getShellEnv,
		get sessionEnvironment() {
			return createCodingAgentSessionCommandEnvironment(context.readSessionId?.() ?? context.sessionId, context.env);
		},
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
					commandSession: command.commandSession,
					protectedDirectories: pathPolicy.protectedCommandDirectories,
					editPathPolicy: createCodingAgentEditPathPolicy(pathPolicy.boundaries),
					writePathPolicy: createCodingAgentWritePathPolicy(pathPolicy.boundaries),
					configurationSource: context.configurationSource,
					onFileMutated: context.onFileMutated,
				}),
		},
		dispose() {
			readSession.dispose();
			// 独立子宿主不一定另有 RuntimeHost 授权存储，不能让许可随同名会话复活。
			clearSessionGrants(context.readSessionId?.() ?? context.sessionId);
			command.dispose();
		},
	};
}
