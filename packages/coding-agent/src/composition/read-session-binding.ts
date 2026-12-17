import { InitializationRollbackScope, type RuntimeSessionCreateRequest } from "@tengen/runtime-core";
import type { RuntimeToolDefinition, RuntimeToolResult } from "@tengen/runtime-core/kernel";
import {
	SessionExtensionComposition,
	type SessionExtensionFunctionSource,
} from "@tengen/runtime-core/session-extensions";
import type { InMemoryCodingToolRegistry } from "@tengen/runtime-tools";
import {
	CODING_AGENT_SANDBOX_AUTHORIZATION_RUNTIME,
	createCodingAgentSandboxAuthorizationSessionExtension,
} from "../execution/sandbox/authorization-session-extension.js";
import { type ConversationScenario, DEFAULT_SCENARIO } from "../profiles/index.js";
import type {
	CodingAgentRuntimeSessionOptions,
	CodingAgentSessionExecutionEnvironment,
	CodingAgentSessionExecutionEnvironmentFactory,
} from "./contracts/index.js";
import { DEFAULT_CODING_AGENT_RUNTIME_ID } from "./runtime-agent-definition.js";
import { bindCodingAgentSessionExecution } from "./session-initialization/execution-binding.js";
import { selectCodingAgentSession } from "./session-selection.js";

interface ReadSessionOptions {
	readonly cwd: string;
	readonly agentId?: string;
	readonly scenario?: ConversationScenario;
	readonly createSessionExecutionEnvironment: CodingAgentSessionExecutionEnvironmentFactory;
	readonly sessionExtensionFunctions?: SessionExtensionFunctionSource;
	readonly sourceRegistry?: InMemoryCodingToolRegistry;
}

interface ReadSessionBinding {
	readonly sessionId: string;
	readonly agentId: string;
	readonly cwd: string;
	readonly read: RuntimeToolDefinition;
	dispose(): Promise<void>;
}

// 只接受已接入的产品配置；不能静默忽略插件、实例修订或额外工具所携带的策略。
const READ_SESSION_FIELDS = new Set<string>([
	"sessionId",
	"cwd",
	"scenario",
	"model",
	"thinkingLevel",
	"executionMode",
	"sandboxHostPath",
	"linuxBubblewrapPath",
	"macosSandboxExecPath",
] satisfies (keyof CodingAgentRuntimeSessionOptions)[]);

function assertReadSessionConfiguration(
	request: RuntimeSessionCreateRequest,
	session: CodingAgentRuntimeSessionOptions,
) {
	if (session.executionMode !== "sandbox") throw new Error("Read-only Coding Agent Session requires sandbox mode");
	for (const [key, value] of Object.entries(request.agent ?? {})) {
		if (value !== undefined && key !== "id" && key !== "sessionConfiguration") {
			throw new Error(`Unsupported read-only Coding Agent selection: ${key}`);
		}
	}
	for (const [key, value] of Object.entries(session)) {
		if (value === undefined || READ_SESSION_FIELDS.has(key)) continue;
		if (
			value === false &&
			["enableBackgroundTasks", "automaticRetry", "includeAgentSkills", "memoryMode"].includes(key)
		)
			continue;
		throw new Error(`Unsupported read-only Coding Agent Session field: ${key}`);
	}
}

// 旧宿主还允许仅做路径复核的沙箱；本入口必须由会话文件宿主固定读取目标。
function requireManagedRead(
	environment: CodingAgentSessionExecutionEnvironment,
): CodingAgentSessionExecutionEnvironment {
	return {
		registrations: environment.registrations,
		backgroundService: environment.backgroundService,
		sandbox: {
			createToolSet(host) {
				const tools = environment.sandbox.createToolSet(host);
				if (typeof tools?.hostServices.prepareRead !== "function") {
					throw new Error("A managed sandbox read preparation port is required");
				}
				return tools;
			},
		},
		dispose: () => environment.dispose(),
	};
}

/** 隔离后端只取得当前会话受管的 read，不创建 Kernel、会话仓库或输入队列。 */
export async function bindCodingAgentReadSession(
	request: RuntimeSessionCreateRequest,
	options: ReadSessionOptions,
): Promise<ReadSessionBinding> {
	const agentId = options.agentId ?? DEFAULT_CODING_AGENT_RUNTIME_ID;
	const scenario = options.scenario ?? DEFAULT_SCENARIO;
	const sessionOptions = selectCodingAgentSession(request, agentId, scenario);
	const { sessionId } = sessionOptions;
	const { cwd } = options;
	if (!cwd.trim() || (sessionOptions.cwd !== undefined && sessionOptions.cwd !== cwd)) {
		throw new Error("Read-only Coding Agent Session workspace mismatch");
	}
	assertReadSessionConfiguration(request, sessionOptions);
	const resources = new InitializationRollbackScope();
	try {
		const extensions = await SessionExtensionComposition.create({
			functions: options.sessionExtensionFunctions,
			definitions: [createCodingAgentSandboxAuthorizationSessionExtension()],
		});
		resources.defer({ id: "sandbox-authorization", rollback: () => extensions.dispose() });
		const execution = await bindCodingAgentSessionExecution({
			createSessionExecutionEnvironment: async (context) =>
				requireManagedRead(await options.createSessionExecutionEnvironment(context)),
			sessionOptions,
			cwd,
			agentDir: request.agentDir,
			scenario,
			readSessionId: () => sessionId,
			activation: { mode: "explicit", toolNames: ["read"] },
			sourceRegistry: options.sourceRegistry,
			sandboxAuthorization: extensions.services.require(CODING_AGENT_SANDBOX_AUTHORIZATION_RUNTIME),
		});
		resources.defer({ id: "execution-runtime", rollback: () => execution.dispose() });
		const read = execution.readAvailableTools().get("read");
		if (!read || read.bindForTurn) throw new Error("A static managed sandbox read tool is required");

		// 先撤销审批和在途读取，再释放文件会话；旧工具句柄不能在同名会话重开后继续使用。
		const lifetime = new AbortController();
		const pending = new Set<Promise<RuntimeToolResult>>();
		let closing: Promise<void> | undefined;
		resources.defer({
			id: "pending-reads",
			async rollback() {
				lifetime.abort();
				await Promise.allSettled(pending);
			},
		});
		return {
			sessionId,
			agentId,
			cwd,
			read: {
				...read,
				async execute(call) {
					const signal = AbortSignal.any([call.signal, lifetime.signal]);
					signal.throwIfAborted();
					const result = read.execute({ ...call, signal });
					pending.add(result);
					try {
						return await result;
					} finally {
						pending.delete(result);
					}
				},
			},
			dispose() {
				closing ??= resources.dispose("Read-only Coding Agent Session disposal failed");
				return closing;
			},
		};
	} catch (error) {
		return resources.rollback(error, "Read-only Coding Agent Session binding and rollback failed");
	}
}
