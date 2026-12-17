import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
	type AgentPluginContinuationResult,
	type AgentPluginRuntimeConfig,
	type AgentPluginRuntimeEffect,
	applySystemPromptOperations,
	type SystemPromptDraft,
} from "../../model-context/index.js";
import { validatePluginRuntimeEffects } from "./runtime-effect-schema.js";

type Provider = NonNullable<AgentPluginRuntimeConfig["systemPromptProviderContributions"]>[number];
type Batch = { pluginId: string; turnId: string; effects: readonly AgentPluginRuntimeEffect[] };
type ProviderBatch = Batch & Pick<Provider, "id" | "handlerId" | "activationId">;
type ToolBatch = Batch & { callId: string };
type Receipt = { toolName: string; callId: string; details: unknown; payload: unknown };
interface TurnEffects {
	providers: ProviderBatch[];
	restored?: Batch[];
	draft?: SystemPromptDraft;
	continuationKey?: string;
	readonly calls: Map<string, { batch: ToolBatch; apply: () => void }>;
	readonly derived: Map<AgentPluginContinuationResult, string>;
}

const id = Type.String({ minLength: 1 });
const source = { pluginId: id, turnId: id, effects: Type.Array(Type.Unknown()) };
const payloadSchema = Type.Object(
	{
		batch: Type.Object({ ...source, callId: id }, { additionalProperties: false }),
		providers: Type.Array(
			Type.Object(
				{ ...source, id, handlerId: id, activationId: Type.Optional(id) },
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);
const detailsSchema = Type.Object({ pluginId: id, toolId: id });

/** 只暂存已校验但尚未确认的 Turn-local 效果。执行结果及提交顺序由后端独占。 */
export class PluginToolEffectCommits {
	private readonly pending = new Map<string, TurnEffects>();

	bind(turnId: string, plugins?: AgentPluginRuntimeConfig) {
		if (this.pending.has(turnId)) throw new Error("Plugin effect binding already active");
		const turn: TurnEffects = { calls: new Map(), providers: [], derived: new Map() };
		this.pending.set(turnId, turn);
		return {
			stagedTool: (callId: string) => {
				const staged = turn.calls.get(callId);
				return staged && { providers: turn.providers, batch: staged.batch };
			},
			restoreTools: (
				receipts: readonly Receipt[],
				check: (name: string, plugin: string) => boolean,
				consumed: (key: string) => boolean,
			) => {
				if (turn.draft || turn.restored || this.pending.get(turnId) !== turn)
					throw new Error("Inactive product binding");
				const { providers, batches } = decodeReceipts(receipts, plugins, check);
				// 留下完整的原始 Provider 快照供再次停止时核对，仅过滤本次交给编排器的视图。
				turn.providers = providers;
				turn.restored = [...providers, ...batches].map((batch) => ({
					...batch,
					effects: continuationView(turn, batch, consumed),
				}));
			},
			takeContinuationKey: () => {
				const key = turn.continuationKey;
				delete turn.continuationKey;
				return key;
			},
			committedTool: (owner: string, callId: string) => {
				if (owner !== turnId || this.pending.get(owner) !== turn) return;
				const apply = turn.calls.get(callId);
				if (apply && turn.calls.delete(callId)) apply.apply();
			},
			release: () => {
				if (this.pending.get(turnId) === turn) this.pending.delete(turnId);
				turn.calls.clear();
				turn.derived.clear();
				turn.draft = undefined;
			},
		};
	}

	restored(turnId: string) {
		return this.pending.get(turnId)?.restored;
	}
	provider(turnId: string, provider: Provider, effects: readonly AgentPluginRuntimeEffect[]) {
		const turn = this.pending.get(turnId);
		if (!turn || !effects.length) return effects;
		const { pluginId, id, handlerId, activationId } = provider;
		const batch = {
			pluginId,
			id,
			handlerId,
			...(activationId !== undefined && { activationId }),
			turnId,
			effects: structuredClone(effects),
		};
		turn.providers.push(batch);
		return continuationView(turn, batch);
	}
	derivedKey(turnId: string, result: AgentPluginContinuationResult) {
		return this.pending.get(turnId)?.derived.get(result);
	}
	stageContinuation(turnId: string, key: string) {
		const turn = this.pending.get(turnId);
		if (turn) turn.continuationKey = key;
	}
	capture(turnId: string, draft: SystemPromptDraft) {
		const current = this.pending.get(turnId);
		if (current) current.draft = draft;
	}

	stage(
		turnId: string,
		callId: string,
		pluginId: string,
		effects: readonly AgentPluginRuntimeEffect[],
		commit: (effects: readonly AgentPluginRuntimeEffect[]) => void,
	): void {
		const turn = this.pending.get(turnId);
		if (!turn?.draft || turn.calls.has(callId)) throw new Error("Invalid plugin effect binding");
		// 工具无新效果也可能是 Provider 续跑后的唯一提交凭据。
		if (!effects.length && !turn.providers.length) return;
		const captured = structuredClone(effects);
		// 与下一次物化复用同样的冲突规则；不允许一组效果中只有工具开关生效、Prompt 出错。
		const operations = captured.filter((op) => op.type !== "setToolEnabled" && op.type !== "requestContinuation");
		const draft = applySystemPromptOperations(turn.draft, pluginId, operations);
		const batch = { turnId, callId, pluginId, effects: captured };
		turn.calls.set(callId, {
			batch,
			apply: () => {
				commit(continuationView(turn, batch));
				turn.draft = draft;
			},
		});
	}
}

export function actionKey(pluginId: string, key: string) {
	return `${pluginId}:action:${key}`;
}

// 区分原轮次和效果序号，不能用正文去重，也不把自动键写进插件公开结果。
function continuationView(turn: TurnEffects, batch: ProviderBatch | ToolBatch, consumed?: (key: string) => boolean) {
	return batch.effects.flatMap((effect, index): AgentPluginRuntimeEffect[] => {
		if (effect.type !== "requestContinuation") return [effect];
		const { idempotencyKey } = effect.result;
		if (idempotencyKey) return consumed?.(actionKey(batch.pluginId, idempotencyKey)) ? [] : [effect];
		const source = "callId" in batch ? ["tool", batch.callId] : ["provider", batch.id];
		const key = JSON.stringify([batch.turnId, batch.pluginId, ...source, index]);
		if (consumed?.(key)) return [];
		const result = { ...effect.result };
		turn.derived.set(result, key);
		return [{ ...effect, result }];
	});
}

function decodeReceipts(
	receipts: readonly Receipt[],
	plugins: AgentPluginRuntimeConfig | undefined,
	check: (name: string, plugin: string) => boolean,
) {
	const batches: ToolBatch[] = [];
	let providers: ProviderBatch[] | undefined;
	for (const { toolName, callId, details, payload } of receipts) {
		if (!Value.Check(payloadSchema, payload) || !Value.Check(detailsSchema, details))
			throw new Error("Invalid plugin receipt");
		const { batch } = payload;
		const tool = plugins?.toolContributions?.find(
			(t) => t.name === toolName && t.pluginId === batch.pluginId && t.id === details.toolId,
		);
		if (!tool || batch.callId !== callId || details.pluginId !== batch.pluginId || !check(toolName, batch.pluginId))
			throw new Error("Missing original plugin contribution");
		if (providers && !Value.Equal(providers, payload.providers)) throw new Error("Inconsistent plugin providers");
		if (!providers) {
			const seen = new Set<string>();
			providers = payload.providers.map((p) => {
				const identity = JSON.stringify([p.pluginId, p.id]);
				if (
					p.turnId !== batch.turnId ||
					seen.has(identity) ||
					!plugins?.systemPromptProviderContributions?.some(
						(original) =>
							original.pluginId === p.pluginId &&
							original.id === p.id &&
							original.handlerId === p.handlerId &&
							original.activationId === p.activationId,
					)
				)
					throw new Error("Missing original prompt provider");
				seen.add(identity);
				return { ...p, effects: checkedEffects(p) };
			});
		}
		batches.push({ ...batch, effects: checkedEffects(batch) });
	}
	return { providers: providers ?? [], batches };
}

function checkedEffects(batch: { pluginId: string; effects: unknown[] }) {
	const effects = validatePluginRuntimeEffects(batch.effects);
	for (const effect of effects) {
		if (
			(effect.type === "addBlock" || effect.type === "replaceBlock") &&
			(effect.block.source.kind !== "plugin" || effect.block.source.pluginId !== batch.pluginId)
		)
			throw new Error("Invalid plugin block source");
	}
	return effects;
}
