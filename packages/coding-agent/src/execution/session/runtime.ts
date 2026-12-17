import type {
	RuntimeExecutionModeUpdate,
	RuntimeResourceContext,
	RuntimeSessionExecutionController,
	SessionExecutionMode,
} from "@tengen/runtime-core";
import type {
	AgentFeatureDefinition,
	AgentSession,
	CapabilityBinding,
	RuntimeToolDefinition,
	RuntimeToolExecutionRequest,
} from "@tengen/runtime-core/kernel";
import { sessionExtensionObservation } from "@tengen/runtime-core/session-extensions";
import {
	type BackgroundCommandService,
	CODING_TOOL_AVAILABILITY_ERROR_CODES,
	type CodingToolAvailabilityErrorCode,
	type CodingToolCatalogEntry,
	type CodingToolRegistration,
	createCodingToolsFeature,
	GenerationalCodingToolCatalog,
	guardCodingToolRegistration,
	InMemoryCodingToolRegistry,
} from "@tengen/runtime-tools";
import type { CodingAgentSessionExecutionEnvironment } from "../../composition/contracts/session-execution-environment.js";
import {
	createTaskOutputToolRegistration,
	createTaskStopToolRegistration,
} from "../../features/background-tasks/index.js";
import {
	type CodingAgentRuntimeToolRegistration,
	type CodingAgentToolActivation,
	selectCodingAgentToolRegistrations,
} from "../../runtime-contracts/index.js";
import {
	declareCodingAgentPlatformTools,
	isCodingAgentSessionExecutionToolName,
	SESSION_EXECUTION_TOOL_NAMES,
} from "../../tool-policy/platform-tool-declarations.js";
import { CODING_AGENT_BACKGROUND_TASKS_OBSERVATION } from "../background/background-work-session-extension-contract.js";
import { buildCodingAgentBackgroundCommandNotification } from "../background/notification.js";
import type { CodingAgentSandboxAuthorizationPort } from "../sandbox/authorization-contract.js";
import { type CodingAgentSandboxTools, createCodingAgentSandboxTools } from "../sandbox/tool-registrations.js";

const SESSION_EXECUTION_FEATURE_ID = "coding-session-execution-tools";

export type CodingAgentSessionExecutionRuntimeOptions = {
	readonly cwd: string;
	readonly activation: CodingAgentToolActivation;
	readonly environment: CodingAgentSessionExecutionEnvironment;
	readonly initialMode?: SessionExecutionMode;
	readonly sandboxHostPath?: string;
	readonly linuxBubblewrapPath?: string;
	readonly macosSandboxExecPath?: string;
	readonly readSessionId: () => string;
	readonly sourceRegistry?: InMemoryCodingToolRegistry;
	readonly resolveToolEntry?: (toolName: string) => CodingToolCatalogEntry | undefined;
	readonly sandboxAuthorization: CodingAgentSandboxAuthorizationPort;
} & (
	| { readonly resourceContext: RuntimeResourceContext; readonly enableBackgroundTasks?: boolean }
	| { readonly resourceContext?: never; readonly enableBackgroundTasks: false; readonly initialMode: "sandbox" }
);

/** Session-local 的命令、后台任务与 sandbox 执行组合。 */
export class CodingAgentSessionExecutionRuntime {
	readonly backgroundService: BackgroundCommandService;
	readonly feature: AgentFeatureDefinition;
	private readonly catalog: GenerationalCodingToolCatalog;
	private unbindCommandRevocation?: () => void;
	private disposeTaskEvents: (() => void) | undefined;
	private disposeTaskNotifications: (() => void) | undefined;
	private readonly fullAccessRegistrations: readonly CodingAgentRuntimeToolRegistration[];
	private readonly fullAccessCommandToolName: string | undefined;
	private readonly sourceBindings = new Map<string, CapabilityBinding | undefined>();
	private mode: SessionExecutionMode;
	private sandboxTools: CodingAgentSandboxTools | undefined;
	private nextCatalogGeneration = 0;

	constructor(private readonly options: CodingAgentSessionExecutionRuntimeOptions) {
		this.mode = options.initialMode ?? "full-access";
		this.backgroundService = options.environment.backgroundService;
		this.fullAccessRegistrations = [
			...declareCodingAgentPlatformTools(
				options.environment.registrations.filter(({ tool }) => !BACKGROUND_TASK_TOOL_NAMES.has(tool.name)),
			),
			createTaskOutputToolRegistration({
				backgroundService: this.backgroundService,
				readSessionId: options.readSessionId,
			}),
			createTaskStopToolRegistration({
				backgroundService: this.backgroundService,
				readSessionId: options.readSessionId,
			}),
		].map((registration) => inheritModelOrder(registration, options.resolveToolEntry?.(registration.tool.name)));
		this.fullAccessCommandToolName = this.fullAccessRegistrations.find(({ tool }) =>
			COMMAND_TOOL_NAMES.has(tool.name),
		)?.tool.name;
		for (const toolName of SESSION_EXECUTION_TOOL_NAMES) {
			this.sourceBindings.set(toolName, options.resolveToolEntry?.(toolName)?.binding);
		}
		const initialMode = this.buildMode(this.mode, this.fullAccessRegistrations, {
			mode: this.mode,
			sessionId: options.readSessionId(),
			sandboxHostPath: options.sandboxHostPath,
			linuxBubblewrapPath: options.linuxBubblewrapPath,
			macosSandboxExecPath: options.macosSandboxExecPath,
		});
		this.sandboxTools = initialMode.sandboxTools;
		const initialRegistry = this.createModeRegistry(initialMode.registrations);
		this.catalog = new GenerationalCodingToolCatalog(initialRegistry, {
			resolveAvailabilityErrorCode: (toolName) => this.resolveAvailabilityErrorCode(toolName),
		});
		this.feature = createCodingToolsFeature({
			id: SESSION_EXECUTION_FEATURE_ID,
			catalog: this.catalog,
			selectRegistrations: (registrations) => {
				const selectedNames = new Set(
					selectCodingAgentToolRegistrations(
						this.fullAccessRegistrations,
						withBackgroundTaskCapability(options.activation, options.enableBackgroundTasks !== false),
					).map(({ tool }) => tool.name),
				);
				const hasSelectedCommandTool =
					options.activation.mode === "explicit"
						? options.activation.toolNames.some((name) => COMMAND_TOOL_NAMES.has(name))
						: selectedNames.has("bash") || selectedNames.has("shell");
				return registrations.filter(
					({ tool }) =>
						selectedNames.has(tool.name) || (hasSelectedCommandTool && COMMAND_TOOL_NAMES.has(tool.name)),
				);
			},
			filterRegistration: (registration) =>
				this.isEnabled(registration.tool.name) &&
				this.resolveAvailabilityErrorCode(registration.tool.name) === undefined,
		});
		this.bindBackgroundTaskObservers();
		const binding = this.fullAccessCommandToolName && this.sourceBindings.get(this.fullAccessCommandToolName);
		if (binding && options.sourceRegistry) {
			const signal = options.sourceRegistry.revocationSignal(binding);
			const terminate = () => {
				for (const task of this.backgroundService.list()) {
					if (task.status === "running") this.backgroundService.stop(task.id, "dispose");
				}
			};
			if (signal.aborted) terminate();
			else signal.addEventListener("abort", terminate, { once: true });
			this.unbindCommandRevocation = () => signal.removeEventListener("abort", terminate);
		}
	}

	createExecutionController(session: AgentSession): RuntimeSessionExecutionController {
		return {
			isBusy: () =>
				session.state === "running" || session.state === "cancelling" || session.state === "recovery_required",
			reconfigure: async (update) => {
				const nextMode = this.buildMode(update.mode, this.fullAccessRegistrations, update);
				const next = this.createModeRegistry(nextMode.registrations);
				this.catalog.publish(next);
				this.mode = update.mode;
				this.sandboxTools = nextMode.sandboxTools;
			},
		};
	}

	async quiesceBackgroundCommands(): Promise<void> {
		this.unbindBackgroundTaskObservers();
		try {
			await this.backgroundService.shutdown();
		} finally {
			this.bindBackgroundTaskObservers();
		}
	}

	private bindBackgroundTaskObservers(): void {
		const { resourceContext } = this.options;
		if (!resourceContext) return;
		this.disposeTaskEvents = this.backgroundService.subscribe(() => {
			void resourceContext
				.reportObservation({
					...sessionExtensionObservation(CODING_AGENT_BACKGROUND_TASKS_OBSERVATION, this.backgroundService.list()),
					source: "tool",
				})
				.catch((error: unknown) => {
					console.warn("[coding-agent-runtime] failed to publish background task observation", error);
				});
		});
		this.disposeTaskNotifications = this.backgroundService.subscribeNotifications((task) => {
			void resourceContext
				.deliverAsyncContext([
					{
						type: "task-notification",
						content: [{ type: "text", text: buildCodingAgentBackgroundCommandNotification(task) }],
						modelVisible: true,
						display: true,
					},
				])
				.catch((error: unknown) => {
					console.warn("[coding-agent-runtime] failed to deliver background task notification", error);
				});
		});
	}

	private unbindBackgroundTaskObservers(): void {
		this.disposeTaskNotifications?.();
		this.disposeTaskNotifications = undefined;
		this.disposeTaskEvents?.();
		this.disposeTaskEvents = undefined;
	}

	/**
	 * 组合层的只读工具（ls/glob/grep/find/tree）不归本运行时注册，但沙箱模式下必须与 read
	 * 同一守卫，否则可绕过拒绝列表（tengen-agent/tengen#112）。平台没有 sandbox 后端时
	 * read 本身也不可用，这里同样拒绝。
	 */
	async executeReadOnlyTool<TInput extends object>(
		tool: RuntimeToolDefinition<TInput>,
		request: RuntimeToolExecutionRequest<TInput>,
	) {
		if (this.mode === "full-access") return tool.execute(request);
		if (!this.sandboxTools) {
			throw new Error(`Access denied by sandbox: no sandbox backend is available for tool "${tool.name}".`);
		}
		return this.sandboxTools.guardReadOnlyTool(tool).execute(request);
	}

	/** 命令只有一个宿主槽，空闲视图与当前平台实际注册名保持一致。 */
	projectExecutionNames(names: readonly string[], activation: CodingAgentToolActivation): string[] {
		const available = this.readAvailableTools();
		const command = [...COMMAND_TOOL_NAMES].find((name) => available.has(name));
		const result = new Set<string>();
		for (const name of names) {
			if (COMMAND_TOOL_NAMES.has(name)) {
				if (command) result.add(command);
			} else if (available.has(name) || (!isCodingAgentSessionExecutionToolName(name) && !this.ownsTool(name)))
				result.add(name);
		}
		if (
			command &&
			activation.mode === "explicit" &&
			activation.toolNames.some((name) => COMMAND_TOOL_NAMES.has(name))
		)
			result.add(command);
		return [...result];
	}

	readMode(): SessionExecutionMode {
		return this.mode;
	}

	readRegistrations(): readonly CodingToolRegistration[] {
		return this.catalog.snapshot().registrations;
	}

	readAvailableTools(): ReadonlyMap<string, CodingToolRegistration["tool"]> {
		return new Map(
			this.catalog
				.snapshot()
				.entries.map(
					(entry) => [entry.registration.tool.name, guardCodingToolRegistration(this.catalog, entry)] as const,
				)
				.filter(
					([toolName]) => this.isEnabled(toolName) && this.resolveAvailabilityErrorCode(toolName) === undefined,
				),
		);
	}

	ownsTool(toolName: string): boolean {
		// 即使当前平台无法构造沙箱，执行工具也不能回落到组合层的直连实现。
		if (!this.catalog.resolve(toolName)) return isCodingAgentSessionExecutionToolName(toolName);
		if (!this.options.resolveToolEntry) return true;
		const sourceToolName = this.resolveSourceToolName(toolName);
		const sourceBinding = this.sourceBindings.get(sourceToolName);
		if (!sourceBinding) return false;
		const current = this.options.resolveToolEntry(sourceToolName);
		return current === undefined || sameBinding(sourceBinding, current.binding);
	}

	async dispose(): Promise<void> {
		this.unbindCommandRevocation?.();
		this.unbindBackgroundTaskObservers();
		try {
			await this.backgroundService.shutdown();
		} finally {
			await this.options.environment.dispose();
		}
	}

	private resolveSourceToolName(toolName: string): string {
		if (this.sourceBindings.get(toolName) !== undefined) return toolName;
		if (COMMAND_TOOL_NAMES.has(toolName) && this.fullAccessCommandToolName) {
			return this.fullAccessCommandToolName;
		}
		return toolName;
	}

	private resolveSourceToolEntry(toolName: string): CodingToolCatalogEntry | undefined {
		const resolveToolEntry = this.options.resolveToolEntry;
		if (!resolveToolEntry) return undefined;
		const direct = resolveToolEntry(toolName);
		if (direct) return direct;
		if (COMMAND_TOOL_NAMES.has(toolName) && this.fullAccessCommandToolName) {
			return resolveToolEntry(this.fullAccessCommandToolName);
		}
		return undefined;
	}

	private resolveAvailabilityErrorCode(toolName: string): CodingToolAvailabilityErrorCode | undefined {
		const resolveToolEntry = this.options.resolveToolEntry;
		if (!resolveToolEntry) return undefined;
		const sourceToolName = this.resolveSourceToolName(toolName);
		const sourceBinding = this.sourceBindings.get(sourceToolName);
		const current = resolveToolEntry(sourceToolName);
		if (!sourceBinding || !current) return CODING_TOOL_AVAILABILITY_ERROR_CODES.UNAVAILABLE;
		if (current.state === "revoked") return CODING_TOOL_AVAILABILITY_ERROR_CODES.REVOKED;
		if (!sameBinding(sourceBinding, current.binding)) {
			return CODING_TOOL_AVAILABILITY_ERROR_CODES.DEFINITION_CHANGED;
		}
		if (current.state === "deactivated") return CODING_TOOL_AVAILABILITY_ERROR_CODES.DEACTIVATED;
		return undefined;
	}

	private isEnabled(toolName: string): boolean {
		return this.options.enableBackgroundTasks !== false || !BACKGROUND_TASK_TOOL_NAMES.has(toolName);
	}

	private buildMode(
		mode: SessionExecutionMode,
		fullAccessRegistrations: readonly CodingAgentRuntimeToolRegistration[],
		update: RuntimeExecutionModeUpdate,
	): {
		readonly registrations: readonly CodingAgentRuntimeToolRegistration[];
		readonly sandboxTools?: CodingAgentSandboxTools;
	} {
		const taskRegistrations = fullAccessRegistrations.filter(
			({ tool }) => tool.name === "task_output" || tool.name === "task_stop",
		);
		if (mode === "full-access") return { registrations: fullAccessRegistrations };
		const sandboxTools = createCodingAgentSandboxTools({
			cwd: this.options.cwd,
			authorization: this.options.sandboxAuthorization,
			environment: this.options.environment.sandbox,
			windowsSandboxHostPath: update.sandboxHostPath,
			linuxBubblewrapPath: update.linuxBubblewrapPath,
			macosSandboxExecPath: update.macosSandboxExecPath,
			getSessionId: this.options.readSessionId,
		});
		return {
			registrations: [
				...declareCodingAgentPlatformTools(sandboxTools?.registrations ?? []).map((registration) =>
					inheritModelOrder(registration, this.resolveSourceToolEntry(registration.tool.name)),
				),
				...taskRegistrations,
			],
			sandboxTools,
		};
	}

	private createModeRegistry(
		registrations: readonly CodingAgentRuntimeToolRegistration[],
	): InMemoryCodingToolRegistry {
		this.nextCatalogGeneration += 1;
		return new InMemoryCodingToolRegistry(registrations.map(toRuntimeExecutionRegistration), {
			sourceId: `coding-session-execution-tools:${this.nextCatalogGeneration}`,
			revocationSource: this.options.sourceRegistry,
			sourceBinding: (name) => this.sourceBindings.get(this.resolveSourceToolName(name)),
		});
	}
}

const COMMAND_TOOL_NAMES = new Set<string>(["bash", "shell"]);
const BACKGROUND_TASK_TOOL_NAMES = new Set<string>(["task_output", "task_stop"]);

export { isCodingAgentSessionExecutionToolName } from "../../tool-policy/platform-tool-declarations.js";

function inheritModelOrder(
	registration: CodingAgentRuntimeToolRegistration,
	source: CodingToolCatalogEntry | undefined,
): CodingAgentRuntimeToolRegistration {
	const modelOrder = source?.registration.modelOrder;
	const resultPolicy = source?.registration.resultPolicy;
	return {
		...registration,
		...(modelOrder === undefined ? {} : { modelOrder, tool: { ...registration.tool, modelOrder } }),
		...(resultPolicy ? { resultPolicy } : {}),
	};
}

function toRuntimeExecutionRegistration(registration: CodingAgentRuntimeToolRegistration): CodingToolRegistration {
	const { scopeUse: _scopeUse, requires: _requires, category: _category, ...runtimeRegistration } = registration;
	return runtimeRegistration;
}

function withBackgroundTaskCapability(
	activation: CodingAgentToolActivation,
	enabled: boolean,
): CodingAgentToolActivation {
	if (!enabled || activation.mode === "explicit") return activation;
	return {
		...activation,
		capabilities: new Set([...(activation.capabilities ?? []), "bg-tasks"]),
	};
}

function sameBinding(left: CapabilityBinding, right: CapabilityBinding): boolean {
	return (
		left.sourceId === right.sourceId && left.capabilityId === right.capabilityId && left.revision === right.revision
	);
}
