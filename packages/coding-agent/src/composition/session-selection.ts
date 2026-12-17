import type { RuntimeSessionCreateRequest } from "@tengen/runtime-core";
import { type ConversationScenario, DEFAULT_SCENARIO } from "../profiles/index.js";
import { type CodingAgentRuntimeSessionOptions, requireCodingAgentRuntimeSessionOptions } from "./contracts/index.js";

/** 先核对产品身份和场景，再由后端选择实际执行资源。 */
export function selectCodingAgentSession(
	request: RuntimeSessionCreateRequest,
	agentId: string,
	scenario: ConversationScenario,
): CodingAgentRuntimeSessionOptions {
	if (request.agent && request.agent.id !== agentId) {
		throw new Error(`Coding Agent Composition cannot execute Agent ${request.agent.id}; expected ${agentId}`);
	}
	const options = readCodingAgentSessionOptions(request);
	if ((options.scenario ?? DEFAULT_SCENARIO) !== scenario) {
		throw new Error(
			`Coding Agent Composition scenario mismatch: expected ${scenario}, received ${options.scenario ?? DEFAULT_SCENARIO}`,
		);
	}
	return options;
}

export function readCodingAgentSessionOptions(request: RuntimeSessionCreateRequest): CodingAgentRuntimeSessionOptions {
	const options = requireCodingAgentRuntimeSessionOptions(request.agent?.sessionConfiguration);
	if (request.sessionId !== undefined && request.sessionId !== options.sessionId) {
		throw new Error(
			`Coding Agent Runtime Session identity mismatch: expected ${options.sessionId}, received ${request.sessionId}`,
		);
	}
	return {
		...options,
		cwd: request.cwd ?? options.cwd,
		model: request.model ?? options.model,
		thinkingLevel: request.thinkingLevel ?? options.thinkingLevel,
		executionMode: request.executionMode,
		env: request.env ?? options.env,
		sandboxHostPath: request.sandboxHostPath ?? options.sandboxHostPath,
		linuxBubblewrapPath: request.linuxBubblewrapPath ?? options.linuxBubblewrapPath,
		macosSandboxExecPath: request.macosSandboxExecPath ?? options.macosSandboxExecPath,
	};
}
