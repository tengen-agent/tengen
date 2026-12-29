import type { Message } from "@tengen/ai";
import type {
	ConversationDocument,
	RuntimeDocumentParticipant,
	RuntimeDocumentParticipantContext,
} from "@tengen/runtime-core";
import type {
	AgentFeature,
	AgentFeatureDefinition,
	RuntimeToolDefinition,
	StoredSessionEvent,
} from "@tengen/runtime-core/kernel";
import {
	isValidTaskName,
	type SubagentChildHandle,
	SubagentCoordinator,
	type SubagentLifecycle,
	type SubagentSnapshot,
	type SubagentSpawnRequest,
	type SubagentTypeDefinition,
	type SubagentTypeRegistryLike,
	taskPath,
} from "@tengen/runtime-subagents";
import type { CodingAgentSubagentWorkRuntime } from "../../execution/background/work-controller.js";
import type {
	CodingAgentSubagentSnapshot,
	CodingAgentWorkflowDispatcherPort,
	CodingAgentWorkflowDispatchRequest,
} from "../../runtime-contracts/index.js";
import type { CodingAgentSubagentProfile } from "../contracts/index.js";
import { createLocalSubagentId } from "./local-id.js";
import { ManagedDispatch } from "./managed-dispatch.js";
import type { ManagedSubagentSource } from "./managed-policy.js";
import { createSubagentMaster } from "./master-tool.js";
import { CODING_AGENT_SUBAGENT_TYPE_WORKFLOW, createDefaultCodingAgentSubagentTypeRegistry } from "./profiles.js";
import { CodingAgentSubagentStatePersistence } from "./state-persistence.js";
import { CodingAgentSubagentTodoProjection, toSubagentSnapshot } from "./todo-progress-projection.js";
import { createCodingAgentSubagentRuntimeToolRegistrations } from "./tool-registrations.js";

export type { CodingAgentSubagentProfile } from "../contracts/index.js";
export {
	CODING_AGENT_SUBAGENT_TYPE_EXPLORER,
	CODING_AGENT_SUBAGENT_TYPE_GENERAL,
	CODING_AGENT_SUBAGENT_TYPE_WORKFLOW,
	createDefaultCodingAgentSubagentTypeRegistry,
} from "./profiles.js";

export interface CodingAgentSubagentRuntimeOptions {
	readonly parentSessionId: string;
	readonly managed?: ManagedSubagentSource;
	readonly maxConcurrent?: number;
	readonly createEntryId?: () => string;
	readonly lifecycle?: SubagentLifecycle;
	readonly typeRegistry?: SubagentTypeRegistryLike<CodingAgentSubagentProfile>;
	readonly readParentMessages: () => Promise<readonly Message[]>;
	readonly createChild: (
		request: SubagentSpawnRequest,
		type: SubagentTypeDefinition<CodingAgentSubagentProfile>,
		forkContext: readonly Message[] | undefined,
		todo: CodingAgentSubagentChildTodoBinding,
		signal?: AbortSignal,
	) => Promise<SubagentChildHandle>;
	readonly reopenChild?: (
		snapshot: SubagentSnapshot,
		type: SubagentTypeDefinition<CodingAgentSubagentProfile>,
		forkContext: readonly Message[] | undefined,
		todo: CodingAgentSubagentChildTodoBinding,
		signal?: AbortSignal,
	) => Promise<SubagentChildHandle>;
	readonly onNotify?: (agents: readonly CodingAgentSubagentSnapshot[]) => void;
	readonly onUpdate?: (agents: readonly CodingAgentSubagentSnapshot[]) => void;
	readonly formatInitialMessage?: (snapshot: SubagentSnapshot, message: string) => string;
	readonly validateRecoveredChild?: (snapshot: SubagentSnapshot) => Promise<string | undefined>;
	readonly onRecoveryIssue?: (message: string) => void;
	readonly onError?: (error: unknown, operation: string) => void;
}

export interface CodingAgentSubagentChildTodoBinding {
	readonly initialItems?: readonly string[];
	onItemsChanged(items: readonly { readonly status: string }[]): void;
}

/**
 * Coding Agent Session-local 子代理能力。
 *
 * 调度器只认识 Child Handle；具体 Session、模型、工具、存储和 MCP 继承由
 * Composition Root 注入的 Child Factory 决定。
 */
export class CodingAgentSubagentRuntime
	implements CodingAgentSubagentWorkRuntime, CodingAgentWorkflowDispatcherPort, RuntimeDocumentParticipant
{
	readonly feature: AgentFeatureDefinition;
	private readonly coordinator: SubagentCoordinator<CodingAgentSubagentProfile>;
	private readonly persistence: CodingAgentSubagentStatePersistence;
	private readonly todoProjection = new CodingAgentSubagentTodoProjection();
	private readonly tools: readonly RuntimeToolDefinition[];
	private disposed = false;
	private readonly managed?: ManagedDispatch;
	private readonly hidden = new Set<string>();
	private readonly update?: CodingAgentSubagentRuntimeOptions["onUpdate"];

	constructor(options: CodingAgentSubagentRuntimeOptions) {
		const reopenChild = options.reopenChild;
		this.update = options.onUpdate;
		const managed = options.managed
			? new ManagedDispatch(
					options.managed,
					options.createEntryId ?? createLocalSubagentId,
					options.readParentMessages,
				)
			: undefined;
		this.managed = managed;
		const registry = options.typeRegistry ?? managed?.registry ?? createDefaultCodingAgentSubagentTypeRegistry();
		this.coordinator = new SubagentCoordinator({
			parentSessionId: options.parentSessionId,
			typeRegistry: registry,
			maxConcurrent: options.maxConcurrent,
			lifecycle: options.lifecycle,
			formatInitialMessage: options.formatInitialMessage ?? (managed ? (_snapshot, message) => message : undefined),
			onError: options.onError,
			onNotify: (agents) => {
				const snapshots = this.project(agents);
				if (!managed) return options.onNotify?.(snapshots);
				void this.persistence
					.flush()
					.then(() => options.onNotify?.(snapshots))
					.catch((error: unknown) => options.onError?.(error, "notify after persisting subagent"));
			},
			onUpdate: (agents) => {
				this.publishSnapshots(agents, options.onUpdate);
			},
			onDeliveryClaimed: (marker) => this.persistence.recordDelivery(marker),
			factory: {
				create: async (request, type, signal) => {
					const plan = request.reservedId ? managed?.take(request.reservedId, request.agentType) : undefined;
					const history = plan
						? plan.history
						: shouldForkParentContext(type.profile)
							? [...(await options.readParentMessages())]
							: undefined;
					const handle = await options.createChild(
						request,
						plan?.role ?? type,
						history,
						this.createTodoBinding(request.taskName, options.onUpdate, true),
						signal,
					);
					return managed ? guardChild(handle, managed, request.agentType) : handle;
				},
				reopen: reopenChild
					? async (snapshot, type, signal) => {
							const handle = await reopenChild(
								snapshot,
								managed?.require(snapshot.id, snapshot.agentType).role ?? type,
								undefined,
								this.createTodoBinding(snapshot.taskName, options.onUpdate, false),
								signal,
							);
							return managed ? guardChild(handle, managed, snapshot.agentType) : handle;
						}
					: undefined,
			},
		});
		this.persistence = new CodingAgentSubagentStatePersistence({
			parentSessionId: options.parentSessionId,
			readGrant: (id) => managed?.grant(id),
			restoreGrant: (id, grant) => {
				managed?.grants.set(id, grant);
			},
			restore: async (state) => {
				const agents = await prepareRecoveredAgents(state.agents, registry, options);
				for (const snapshot of agents) {
					this.todoProjection.restore(snapshot);
					managed?.restore(snapshot);
				}
				try {
					this.coordinator.restore({
						agents: agents.map(toSubagentSnapshot),
						delivered: state.delivered,
					});
				} catch (error) {
					options.onRecoveryIssue?.(error instanceof Error ? error.message : String(error));
					this.coordinator.restore({ agents: [], delivered: [] });
				}
			},
			onRecoveryIssue: options.onRecoveryIssue,
			createEntryId: options.createEntryId,
		});
		this.tools = managed
			? [
					createSubagentMaster({
						managed,
						coordinator: this.coordinator,
						persistence: this.persistence,
						list: () => this.project(this.coordinator.list()),
						accept: (requests) => this.dispatchWorkflows(requests),
					}),
				]
			: createCodingAgentSubagentRuntimeToolRegistrations(
					() => this.coordinator,
					() => this,
					CODING_AGENT_SUBAGENT_TYPE_WORKFLOW,
				).map(({ tool }) => tool);
		this.feature = {
			id: "coding-agent-subagents",
			prepare: async (): Promise<AgentFeature> => ({
				contribute: async () => ({ tools: this.tools }),
				dispose: async () => {},
			}),
		};
	}

	readTools(): readonly RuntimeToolDefinition[] {
		return this.tools;
	}

	clearFinished(): number {
		if (this.managed) {
			// 面板清理只影响展示；仍允许通过稳定 ID 读取历史及续做。
			const finished = this.list().filter(
				(s) => !s.queuedCount && (s.status === "completed" || s.status === "failed" || s.status === "interrupted"),
			);
			for (const snapshot of finished) this.hidden.add(snapshot.id);
			if (finished.length) this.update?.(this.list());
			return finished.length;
		}
		const cleared = this.coordinator.clearFinished();
		this.todoProjection.prune(this.coordinator.list());
		return cleared;
	}

	list(): readonly CodingAgentSubagentSnapshot[] {
		return this.project(this.coordinator.list()).filter((s) => !this.hidden.has(s.id));
	}

	retryFailed(id: string, expectedGeneration: number): void {
		const task = this.coordinator.get(id);
		if (
			!task ||
			task.id !== id ||
			task.status !== "failed" ||
			task.generation !== expectedGeneration ||
			this.hidden.has(id)
		) {
			throw new Error("STALE_SUBAGENT_FAILURE");
		}
		if (this.managed) {
			// 恢复旧任务时由原授权重建职责，不借用当前父会话的工具或模型权限。
			this.managed.require(id, task.agentType);
			const { limit, maxQueued } = this.managed.catalog();
			this.coordinator.setMaxConcurrent(limit, maxQueued);
		}
		this.coordinator.retryFailed(id, expectedGeneration);
	}

	interrupt(target: string): CodingAgentSubagentSnapshot | undefined {
		if (!this.coordinator.get(target)) return undefined;
		return this.todoProjection.project(this.coordinator.interrupt(target));
	}

	interruptAll(): readonly CodingAgentSubagentSnapshot[] {
		return this.todoProjection.projectAll(this.coordinator.interruptAll());
	}

	dispatchWorkflows(requests: readonly CodingAgentWorkflowDispatchRequest[]): readonly CodingAgentSubagentSnapshot[] {
		const seed = this.todoProjection.seed(requests.filter((r) => r.todos.length));
		try {
			const snapshots = this.coordinator.spawnMany(requests.map(({ todos: _todos, ...request }) => request));
			return this.todoProjection.projectAll(snapshots);
		} catch (error) {
			this.todoProjection.rollback(seed);
			throw error;
		}
	}

	initialize(document: ConversationDocument, context: RuntimeDocumentParticipantContext): Promise<void> {
		return this.persistence.initialize(document, context);
	}

	onDocumentChanged(document: ConversationDocument): Promise<void> {
		return this.persistence.onDocumentChanged(document);
	}

	onSessionEvent(event: StoredSessionEvent): Promise<void> {
		return this.persistence.onSessionEvent(event);
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await this.coordinator.dispose();
		await this.persistence.dispose();
	}

	private project(agents: readonly SubagentSnapshot[]) {
		const snapshots = this.todoProjection.projectAll(agents);
		const managed = this.managed;
		if (!managed) return snapshots;
		return snapshots.map((snapshot) => {
			const projected = managed.project(snapshot);
			return projected.modelKey ? this.persistence.projectResult(projected) : projected;
		});
	}

	private publishSnapshots(
		agents: readonly SubagentSnapshot[],
		onUpdate: CodingAgentSubagentRuntimeOptions["onUpdate"],
	): void {
		const snapshots = this.project(agents);
		this.persistence.recordSnapshots(snapshots);
		for (const s of snapshots)
			if (s.status === "pending" || s.status === "running" || s.status === "queued") this.hidden.delete(s.id);
		onUpdate?.(snapshots.filter((s) => !this.hidden.has(s.id)));
	}

	private createTodoBinding(
		taskName: string,
		onUpdate: CodingAgentSubagentRuntimeOptions["onUpdate"],
		includeInitialItems: boolean,
	): CodingAgentSubagentChildTodoBinding {
		return {
			...(includeInitialItems ? { initialItems: this.todoProjection.readInitialItems(taskName) } : {}),
			onItemsChanged: (items) => {
				if (this.todoProjection.update(taskName, items)) {
					this.publishSnapshots(this.coordinator.list(), onUpdate);
				}
			},
		};
	}
}

// 复用活跃会话的排队任务不会再经过 factory.reopen，真正开始前再次检查撤权。
function guardChild(handle: SubagentChildHandle, managed: ManagedDispatch, type: string): SubagentChildHandle {
	const prompt = handle.prompt.bind(handle);
	const retry = handle.retry?.bind(handle);
	return {
		...handle,
		retry: retry
			? () => {
					managed.require(handle.sessionId, type);
					return retry();
				}
			: undefined,
		prompt: (text) => {
			managed.require(handle.sessionId, type);
			return prompt(text);
		},
	};
}

function shouldForkParentContext(profile: CodingAgentSubagentProfile): boolean {
	return profile.contextPolicy ? profile.contextPolicy.mode === "full" : profile.forkParentContext !== false;
}

async function prepareRecoveredAgents(
	agents: readonly CodingAgentSubagentSnapshot[],
	registry: SubagentTypeRegistryLike<CodingAgentSubagentProfile>,
	options: CodingAgentSubagentRuntimeOptions,
): Promise<CodingAgentSubagentSnapshot[]> {
	const recovered: CodingAgentSubagentSnapshot[] = [];
	for (const snapshot of agents) {
		if (
			snapshot.parentSessionId !== options.parentSessionId ||
			!isValidTaskName(snapshot.taskName) ||
			snapshot.path !== taskPath(snapshot.taskName)
		) {
			options.onRecoveryIssue?.(`Ignoring recovered subagent "${snapshot.id}" with invalid ownership`);
			continue;
		}
		if (!options.managed && !registry.get(snapshot.agentType)) {
			recovered.push(recoveryFailure(snapshot, `Subagent type "${snapshot.agentType}" is no longer registered`));
			continue;
		}
		if (!snapshot.sessionFile && (snapshot.status === "completed" || snapshot.status === "interrupted")) {
			recovered.push(recoveryFailure(snapshot, "Recovered subagent has no child session transcript"));
			continue;
		}
		const validationIssue = snapshot.sessionFile ? await options.validateRecoveredChild?.(snapshot) : undefined;
		recovered.push(
			validationIssue ? recoveryFailure({ ...snapshot, sessionFile: undefined }, validationIssue) : snapshot,
		);
	}
	return recovered;
}

function recoveryFailure(snapshot: CodingAgentSubagentSnapshot, errorMessage: string): CodingAgentSubagentSnapshot {
	return {
		...snapshot,
		status: "failed",
		errorCode: undefined,
		endedAt: Date.now(),
		errorMessage,
		generation: snapshot.generation + 1,
		usage: { ...snapshot.usage },
		todoProgress: snapshot.todoProgress ? { ...snapshot.todoProgress } : undefined,
	};
}
