import { createHash } from "node:crypto";
import { awaitWithContext, BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import type {
	AssistantMessageEventStream,
	Model,
	MutableModels,
	Provider,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	type CommitChange,
	type ConversationId,
	configure,
	defineDoc,
	type Harness,
	ProviderDoc,
	ROOT_CONVERSATION_ID,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import type { SimpleStreamOptions } from "@tengen/ai";
import type { RuntimeTurnModelBinding } from "@tengen/runtime-core/kernel";
import type { DurableHostBinding } from "../ports.js";
import {
	type ChildNotice,
	check,
	type DurableChildPolicy,
	isRound,
	key,
	type Link,
	type Round,
	rounds,
} from "./contracts.js";
import { view } from "./projection.js";

function modelPolicy(model: RuntimeTurnModelBinding["model"]) {
	return createHash("sha256")
		.update(JSON.stringify([model.provider, model.id, model.api, model.baseUrl, model.gatewayUrl]))
		.digest("hex");
}

type Forward = (
	binding: RuntimeTurnModelBinding,
	transcript: TranscriptContext,
	signal: AbortSignal,
	sessionId: string,
	maxTokens?: number,
	cacheRetention?: SimpleStreamOptions["cacheRetention"],
) => AssistantMessageEventStream;
const delivery = defineDoc<{ claimed: Record<string, number> }>({
	kind: "tengen.child.delivery",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ claimed: {} }),
	checkpointWhen: () => true,
});

// 只有终态回执可认领。认领代次与成功正文序号独立；result/list 不访问认领标记。
async function claim(tx: Tx, policy: DurableChildPolicy) {
	const records = await rounds(tx);
	const state = await tx.doc(delivery, ROOT_CONVERSATION_ID);
	const groups = new Map<TaskId, Round[]>();
	for (const record of records) {
		const group = groups.get(record.input.parent) ?? [];
		group.push(record);
		groups.set(record.input.parent, group);
	}
	const claimed: ChildNotice[][] = [];
	for (const batch of groups.values()) {
		if (batch.some((record) => record.state.status !== "terminal")) continue;
		const items: ChildNotice[] = [];
		for (const record of batch) {
			const id = key(record.child);
			if (state.claimed[String(record.id)]) continue;
			if (records.some((r) => r.child === record.child && r.id < record.id && r.state.status !== "terminal"))
				continue;
			const history = records.filter((r) => r.child === record.child && r.id <= record.id);
			const { current, status, result_count, merged } = await view(tx, history);
			state.claimed[String(record.id)] = record.id;
			if (merged) continue;
			items.push({
				id,
				generation: record.id,
				status,
				result_count,
				...(record.input.batch && { batchId: `child-batch:${record.input.parent}` }),
				...(current && check(policy, record.input) && { finalText: current }),
			});
		}
		if (items.length) claimed.push(items);
	}
	return claimed;
}

/** 只持有当前在途的模型资源。派发、排队、唤醒及所有终态均由 Pi 独占。 */
export class ChildRoutes {
	private readonly active = new Map<TaskId, { provider: Provider; cancel: AbortController }>();
	private readonly policy: DurableChildPolicy;
	private harness?: Harness;
	private readonly publishing = new Set<Promise<void>>();
	private models?: MutableModels;
	constructor(
		private readonly host: DurableHostBinding,
		private readonly forward: Forward,
	) {
		if (!host.children) throw new Error("Missing child policy");
		this.policy = host.children;
	}
	private parent?: { model: string; thinking_level: string; modelPolicy: string };
	setParent({ model, reasoning }: RuntimeTurnModelBinding) {
		this.parent = {
			model: `${model.provider}/${model.id}`,
			thinking_level: reasoning ?? "off",
			modelPolicy: modelPolicy(model),
		};
	}
	selection(choice: string, level?: string) {
		if (!this.parent) throw new Error("Missing parent Turn binding");
		if (choice === "parent") return { ...this.parent, choice, thinking_level: level ?? this.parent.thinking_level };
		const current = this.host.model
			.readAvailableModels()
			.find((candidate) => `${candidate.provider}/${candidate.id}` === choice);
		if (!current) return;
		return { choice, model: choice, thinking_level: level ?? "off", modelPolicy: modelPolicy(current) };
	}
	install(models: MutableModels) {
		this.models = models;
		for (const { provider } of this.active.values()) {
			const existing = models.getProvider(provider.id);
			if (!existing) models.setProvider(provider);
			else if (existing !== provider) throw new Error("Conflicting child model");
		}
	}
	async bind(task: TaskId, child: ConversationId, input: Link, signal: AbortSignal) {
		const sessionId = key(child);
		const { model: choice, thinking_level: level } = input;
		const cancel = new AbortController();
		const revoked = this.policy.revoked;
		const admission = revoked ? AbortSignal.any([signal, revoked]) : signal;
		admission.throwIfAborted();
		const pending = this.host.model.bind({
			sessionId,
			operationId: `child:${task}`,
			reason: "preview",
			signal: admission,
			request: { payload: undefined, displayText: input.summary, model: { key: choice, reasoning: level } },
		});
		const binding = await awaitWithContext(Promise.resolve(pending), withAbortSignal(admission, ctx));
		admission.throwIfAborted();
		const {
			provider: source,
			id,
			api,
			name,
			reasoning,
			input: formats,
			cost,
			contextWindow,
			maxTokens,
		} = binding.model;
		if (
			!binding.credential ||
			!maxTokens ||
			choice !== `${source}/${id}` ||
			modelPolicy(binding.model) !== input.modelPolicy ||
			(binding.reasoning ?? "off") !== level ||
			!check(this.policy, input)
		)
			throw new Error("Child model unavailable");
		const route = `tengen.child.${child}`;
		let expected: string | undefined;
		const model: Model<string> = {
			provider: route,
			id,
			api,
			name,
			reasoning,
			input: formats,
			cost,
			contextWindow,
			maxTokens,
			baseUrl: "https://host.invalid",
		};
		const bound: RuntimeTurnModelBinding = {
			...binding,
			credential: {
				resolve: async () => {
					const credential = await binding.credential?.resolve();
					return check(this.policy, input) ? credential : undefined;
				},
			},
		};
		const stream = (
			_model: Model<string>,
			transcript: TranscriptContext,
			options?: Pick<SimpleStreamOptions, "sessionId" | "signal" | "cacheRetention" | "maxTokens">,
		) => {
			if (!expected || options?.sessionId !== expected || !check(this.policy, input))
				throw new Error("Child model denied");
			const lifetime = AbortSignal.any([
				cancel.signal,
				...(options.signal ? [options.signal] : []),
				...(revoked ? [revoked] : []),
			]);
			return this.forward(bound, transcript, lifetime, sessionId, options.maxTokens, options.cacheRetention);
		};
		return async (tx: Tx) => {
			expected = (await tx.doc(ProviderDoc, child)).sessionId;
			await configure(tx, child, { model: { provider: route, modelId: id } });
			this.active.set(task, {
				provider: {
					id: route,
					name,
					auth: { apiKey: { name: "Host", resolve: async () => ({ auth: {} }) } },
					getModels: () => [model],
					stream,
					streamSimple: stream,
				},
				cancel,
			});
		};
	}
	private release(task: TaskId) {
		const item = this.active.get(task);
		if (!item) return;
		item.cancel.abort();
		this.active.delete(task);
		if (this.models?.getProvider(item.provider.id) === item.provider) this.models.deleteProvider(item.provider.id);
	}
	private async publish() {
		if (!this.policy.onNotify || !this.harness) return;
		const batches = await this.harness.commit((tx) => claim(tx, this.policy), ctx);
		for (const batch of batches) {
			try {
				await this.policy.onNotify(batch);
			} catch {
				// 单批回调失败不能让重开失败，也不能阻断其它已认领批次。
				try {
					if (this.policy.onNotifyError) await this.policy.onNotifyError(batch, "child_notification_failed");
					else console.warn("Durable child notification failed");
				} catch {
					console.warn("Durable child notification reporter failed");
				}
			}
		}
	}
	observe(change: CommitChange) {
		if (change.type !== "task" || !isRound(change.value) || change.value.state.status !== "terminal") return;
		this.release(change.value.id);
		// 同步提交观察器不能重入 Harness，且关闭前要等认领事务交接完成。
		const published = Promise.resolve()
			.then(() => this.publish())
			.catch(() => console.warn("Durable child notification failed"));
		this.publishing.add(published);
		void published.finally(() => this.publishing.delete(published));
	}
	async resume(harness: Harness) {
		this.harness = harness;
		const records = await harness.commit(rounds, ctx);
		await this.publish();
		if (records.some((record) => record.state.status !== "terminal")) harness.resume();
	}
	async close() {
		for (const task of this.active.keys()) this.release(task);
		await Promise.all(this.publishing);
		this.harness = undefined;
	}
}
