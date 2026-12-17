import type { RuntimeResourceContext } from "@tengen/runtime-core";
import type { InMemoryCodingToolRegistry } from "@tengen/runtime-tools";
import type { CodingAgentSandboxAuthorizationPort } from "../../execution/sandbox/authorization-contract.js";
import { confirmSandboxPermission } from "../../execution/sandbox/permission-policy.js";
import { CodingAgentSessionExecutionRuntime } from "../../execution/session/runtime.js";
import type { CodingAgentToolActivation } from "../../runtime-contracts/index.js";
import type {
	CodingAgentRuntimeSessionOptions,
	CodingAgentSessionExecutionEnvironmentContext,
	CodingAgentSessionExecutionEnvironmentFactory,
} from "../contracts/index.js";

type ExecutionBindingOptions = Pick<
	CodingAgentSessionExecutionEnvironmentContext,
	"cwd" | "agentDir" | "scenario" | "readPluginSkillRoots" | "configurationSource" | "onFileMutated"
> & {
	readonly createSessionExecutionEnvironment: CodingAgentSessionExecutionEnvironmentFactory;
	readonly readSessionId: () => string;
	readonly sandboxAuthorization: CodingAgentSandboxAuthorizationPort;
	readonly sourceRegistry?: InMemoryCodingToolRegistry;
	readonly sessionOptions: CodingAgentRuntimeSessionOptions;
	readonly activation: CodingAgentToolActivation;
	readonly resourceContext?: RuntimeResourceContext;
};

/** 只绑定产品的执行策略与平台资源，不取得会话存储或调度权。 */
export async function bindCodingAgentSessionExecution(
	options: ExecutionBindingOptions,
): Promise<CodingAgentSessionExecutionRuntime> {
	const { sessionOptions, readSessionId, sandboxAuthorization, sourceRegistry, resourceContext } = options;
	const mode = resourceContext
		? {
				resourceContext,
				enableBackgroundTasks: sessionOptions.enableBackgroundTasks,
				initialMode: sessionOptions.executionMode,
			}
		: ({ enableBackgroundTasks: false, initialMode: "sandbox" } as const);
	const environment = await options.createSessionExecutionEnvironment({
		enableBackgroundTasks: mode.enableBackgroundTasks,
		readPluginSkillRoots: options.readPluginSkillRoots,
		async confirmLocalRead(path, signal) {
			const decision = await confirmSandboxPermission(
				{ authorization: sandboxAuthorization },
				readSessionId(),
				{
					capability: "file.read",
					toolName: "read",
					target: path,
					resolvedTarget: path,
					reason: "远程会话请求读取本机文件，无法核实旧引用的归属。仅本次允许。",
				},
				() => true, // 沿用只显示单次确认的交互。
				signal,
			);
			return decision === "allow_once";
		},
		readSessionId,
		sessionId: readSessionId(),
		cwd: options.cwd,
		agentDir: options.agentDir,
		scenario: options.scenario,
		env: sessionOptions.env,
		configurationSource: options.configurationSource,
		onFileMutated: options.onFileMutated,
	});
	try {
		return new CodingAgentSessionExecutionRuntime({
			...mode,
			cwd: options.cwd,
			activation: options.activation,
			environment,
			sandboxHostPath: sessionOptions.sandboxHostPath,
			linuxBubblewrapPath: sessionOptions.linuxBubblewrapPath,
			macosSandboxExecPath: sessionOptions.macosSandboxExecPath,
			readSessionId,
			sourceRegistry,
			resolveToolEntry: sourceRegistry ? (toolName) => sourceRegistry.resolve(toolName) : undefined,
			sandboxAuthorization,
		});
	} catch (error) {
		try {
			await environment.dispose();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Session execution binding and rollback failed", {
				cause: error,
			});
		}
		throw error;
	}
}
