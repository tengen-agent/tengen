import type { Message } from "@tengen/ai";
import { type SubagentTypeDefinition, SubagentTypeRegistry } from "@tengen/runtime-subagents";
import type { CodingAgentSubagentSnapshot, CodingAgentWorkflowDispatchRequest } from "../../runtime-contracts/index.js";
import { resolveSubagentDefinitions, type SubagentDefinition } from "../../runtime-contracts/subagent-catalog.js";
import type { CodingAgentSubagentProfile } from "../contracts/index.js";
import {
	choicesFor,
	compileRole,
	type ManagedSubagentSource,
	modelKey,
	scopedWriteTools,
	selectModel,
} from "./managed-policy.js";
import { managedTaskContext, writeScopeSchema } from "./managed-task-context.js";
import type { DispatchItem } from "./master-tool.js";

import type { SubagentGrant } from "./state-persistence.js";

type Role = SubagentTypeDefinition<CodingAgentSubagentProfile>;
type Metadata = Pick<
	CodingAgentSubagentSnapshot,
	"alias" | "typeLabel" | "modelKey" | "thinkingLevel" | "executionStartedAt"
>;
interface Allocation {
	role: Role;
	metadata: Metadata;
	grant: SubagentGrant;
	history?: readonly Message[];
	generation: number;
}
function canonical(name: string) {
	return name.normalize("NFKC").trim().toLowerCase();
}
function parseWriteScope(scope: string | undefined) {
	if (scope === undefined) return undefined;
	const parsed = writeScopeSchema.safeParse(scope);
	if (!parsed.success) throw new Error("Expected a relative scope path");
	return parsed.data;
}
/** 同批有多个写入任务时，每项都要声明互不重叠的范围；报错指明任务，便于模型一次改对。 */
function assertWriteScopes(plans: readonly { compiled: Role; grant: SubagentGrant }[]) {
	const writers = plans.flatMap(({ compiled, grant }, index) => {
		const tools = scopedWriteTools(compiled);
		return tools.length ? [{ index, type: compiled.id, tools, scope: grant.writeScope }] : [];
	});
	if (writers.length < 2) return;
	const missing = writers.filter((w) => !w.scope);
	if (missing.length) {
		const tasks = missing.map((w) => `tasks[${w.index}] (${w.type}: ${w.tools.join(", ")})`).join(", ");
		throw new Error(
			`${tasks}: scope is required because this batch has several tasks with write-capable tools. Set a non-overlapping relative path for each.`,
		);
	}
	const scopes = writers.map((w) => ({ ...w, key: `${canonical(w.scope ?? "")}/` }));
	for (const [i, a] of scopes.entries()) {
		const b = scopes.slice(i + 1).find((other) => a.key.startsWith(other.key) || other.key.startsWith(a.key));
		if (b)
			throw new Error(
				`Overlapping write scopes: tasks[${a.index}] "${a.scope}" and tasks[${b.index}] "${b.scope}". Use disjoint paths or dispatch them separately.`,
			);
	}
}
function policy(role: Role, source: ManagedSubagentSource) {
	const { systemPromptAddon: _, ...profile } = role.profile;
	return JSON.stringify([profile, source.readMode()]);
}
function bindTask(role: Role, selected: ReturnType<typeof selectModel>, id: string, grant: SubagentGrant): Role {
	return {
		...role,
		profile: {
			...role.profile,
			selectedModel: selected.model,
			selectedThinkingLevel: selected.thinkingLevel,
			systemPromptVolatileAddon: managedTaskContext(id, role.id, grant.writeScope),
		},
	};
}

/** 只在产品层保存派发时的策略、模型和历史；调度内核只持有稳定身份。 */
export class ManagedDispatch {
	readonly registry = new SubagentTypeRegistry<CodingAgentSubagentProfile>();
	private readonly allocations = new Map<string, Allocation>();
	private readonly recovered = new Map<string, Metadata>();
	readonly grants = new Map<string, SubagentGrant>();
	grant(id: string) {
		return this.allocations.get(id)?.grant ?? this.grants.get(id);
	}
	constructor(
		readonly source: ManagedSubagentSource,
		private readonly createId: () => string,
		private readonly readHistory: () => Promise<readonly Message[]>,
	) {}
	catalog() {
		const catalog = this.source.readCatalog();
		return {
			roles: resolveSubagentDefinitions(catalog),
			limit: catalog.settings.maxConcurrent,
			maxQueued: catalog.settings.maxQueued,
		};
	}
	types(roles: SubagentDefinition[]) {
		return roles.flatMap((role) => {
			if (this.source.isPlan()) {
				try {
					compileRole(role, this.source);
				} catch (error) {
					if (error instanceof Error && error.message.startsWith("POLICY_DENIED")) return [];
					throw error;
				}
			}
			const models = choicesFor(role, this.source).map((c) => ({
				model: c.key,
				resolved: modelKey(c.model),
				levels: c.levels,
				default_level: c.defaultLevel,
			}));
			if (!models.length) return [];
			const compiled = compileRole(role, this.source);
			const effective = compiled.profile;
			return [
				{
					type: role.id,
					source: role.id.split(":").length > 1 ? role.id.split(":")[0] : "builtin",
					label: role.label,
					description: role.description,
					models,
					default_model: role.models.default,
					capabilities: {
						tools: effective.toolPolicy?.mode === "activation" ? effective.toolPolicy.activation : undefined,
						context: role.context,
						skills: effective.skillPolicy,
						mcp: effective.mcpPolicy,
						todo: effective.todoPolicy?.mode === "enabled",
						needs_scope_in_parallel: scopedWriteTools(compiled).length > 0,
					},
				},
			];
		});
	}
	restore(snapshot: CodingAgentSubagentSnapshot) {
		this.recovered.set(snapshot.id, {
			alias: snapshot.alias,
			typeLabel: snapshot.typeLabel,
			modelKey: snapshot.modelKey,
			thinkingLevel: snapshot.thinkingLevel,
			executionStartedAt: snapshot.executionStartedAt,
		});
	}
	project(snapshot: CodingAgentSubagentSnapshot) {
		const allocation = this.allocations.get(snapshot.id);
		if (allocation && snapshot.status === "running" && allocation.generation !== snapshot.generation) {
			allocation.metadata = { ...allocation.metadata, executionStartedAt: Date.now() };
			allocation.generation = snapshot.generation;
		}
		return { ...snapshot, ...(allocation?.metadata ?? this.recovered.get(snapshot.id)) };
	}
	async dispatch(
		items: DispatchItem[],
		roles: SubagentDefinition[],
		origin: string,
		existing: readonly CodingAgentSubagentSnapshot[],
		accept: (requests: CodingAgentWorkflowDispatchRequest[]) => void,
	) {
		const names = new Set(existing.flatMap((s) => (s.alias ? [canonical(s.alias)] : [])));
		const plans = items.map((item, index) => {
			try {
				const role = roles.find((r) => r.id === item.type);
				if (!role) throw new Error("TYPE_DISABLED");
				if (item.name) {
					const name = canonical(item.name);
					if (!name || names.has(name)) throw new Error("IDENTITY_CONFLICT");
					names.add(name);
				}
				const compiled = compileRole(role, this.source);
				if (item.todos && compiled.profile.todoPolicy?.mode !== "enabled") throw new Error("POLICY_DENIED: todo");
				const selected = selectModel(role, this.source, item.model, item.thinking_level);
				const grant: SubagentGrant = {
					policy: policy(compiled, this.source),
					follow: (item.model ?? role.models.default) === "parent",
					writeScope: parseWriteScope(item.scope),
				};
				return { item, role, compiled, selected, id: this.createId(), grant };
			} catch (error) {
				throw new Error(`tasks[${index}]: ${error instanceof Error ? error.message : "invalid task"}`);
			}
		});
		assertWriteScopes(plans);
		const history = plans.some((p) => p.role.context === "full") ? [...(await this.readHistory())] : undefined;
		const batchId = items.length > 1 ? this.createId() : undefined;
		const requests = plans.map(
			({ item, role, compiled, selected, id, grant }): CodingAgentWorkflowDispatchRequest => {
				this.registry.upsert(compiled);
				this.allocations.set(id, {
					role: bindTask(compiled, selected, id, grant),
					grant,
					generation: -1,
					metadata: {
						alias: item.name?.trim(),
						typeLabel: role.label,
						modelKey: modelKey(selected.model),
						thinkingLevel: selected.thinkingLevel,
					},
					history: role.context === "full" ? history : undefined,
				});
				return {
					reservedId: id,
					taskName: `task_${id.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`,
					agentType: item.type,
					title: item.summary,
					message: item.prompt,
					todos: item.todos ?? [],
					originToolCallId: origin,
					batchId,
					deliveryMode: batchId ? "batch" : "terminal",
				};
			},
		);
		try {
			accept(requests);
		} catch (error) {
			for (const p of plans) this.allocations.delete(p.id);
			throw error;
		}
		return plans.map((p) => p.id);
	}
	require(id: string, type: string) {
		const role = this.catalog().roles.find((r) => r.id === type);
		if (!role) throw new Error("TYPE_DISABLED");
		const current = compileRole(role, this.source);
		let allocation = this.allocations.get(id);
		const recovered = this.recovered.get(id);
		const grant = this.grants.get(id);
		if (!allocation && recovered?.modelKey && grant) {
			const selected = selectModel(role, this.source, recovered.modelKey, recovered.thinkingLevel);
			allocation = { role: bindTask(current, selected, id, grant), metadata: recovered, generation: -1, grant };
			if (grant.policy !== policy(current, this.source)) throw new Error("POLICY_DENIED: recovered policy changed");
			this.allocations.set(id, allocation);
			this.registry.upsert(current);
		}
		if (!allocation) throw new Error("NOT_RESUMABLE: original permissions unavailable");
		if (allocation.grant.policy !== policy(current, this.source))
			throw new Error("POLICY_DENIED: capabilities changed; dispatch again");
		const selected = allocation.role.profile.selectedModel;
		if (
			!selected ||
			!choicesFor(role, this.source).some(
				(c) =>
					modelKey(c.model) === modelKey(selected) &&
					c.levels.some((l) => l === allocation.metadata.thinkingLevel),
			)
		) {
			// 跟随项绑定受理时的模型；父级后来切换模型不应改写已排队的选择。
			if (
				!selected ||
				!allocation.grant.follow ||
				!role.models.allowParent ||
				!this.source.readModels().some((m) => modelKey(m) === modelKey(selected))
			)
				throw new Error("MODEL_NOT_ALLOWED");
		}
		return allocation;
	}
	take(id: string, type: string) {
		const allocation = this.require(id, type);
		const history = allocation.history;
		allocation.history = undefined;
		return { role: allocation.role, history };
	}
}
