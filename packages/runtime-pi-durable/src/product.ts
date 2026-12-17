import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import { type ConversationId, defineDoc, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { Context, Message, UserMessage } from "@tengen/ai";
import type { RuntimeTurnPrompt } from "@tengen/runtime-core";
import {
	type AgentRunPreparationResult,
	composeModelCallSystemPrompt,
	type ModelCallFrame,
	type RuntimeSnapshotAcquireContext,
	type RuntimeSnapshotLease,
	type RuntimeToolDefinition,
	type RuntimeToolExecutionRequest,
	type RuntimeToolResult,
	type RuntimeTurnModelBinding,
	resolveModelCallFrame,
	type SessionInput,
} from "@tengen/runtime-core/kernel";

import type { DurableOperations } from "./operation.js";

export type ToolDeclaration = Pick<
	RuntimeToolDefinition,
	"name" | "description" | "inputSchema" | "supportsParallelToolCalls"
>;
/** catalog 只声明本代可能物化的工具上限；真正的执行者只能来自本次已绑定的请求帧。 */
export type DeferredResult = { finish(result: RuntimeToolResult, signal: AbortSignal): Promise<RuntimeToolResult> };
export interface DurableProductLease extends RuntimeSnapshotLease {
	readonly modelBinding: RuntimeTurnModelBinding;
	readonly catalog?: readonly ToolDeclaration[];
	readonly revoked?: AbortSignal;
	/** 自动压缩只接纳提供摘要策略及明确保留预算的产品代次。 */
	readonly compaction?: { readonly automatic: boolean; readonly keepRecentTokens: number };
	/** 受管插件仍走原帧。只把最终物理派发换成已绑定的 Host 调用。 */
	invokeOperation?(
		tool: RuntimeToolDefinition,
		request: RuntimeToolExecutionRequest,
		issue: (input: unknown, signal: AbortSignal) => Promise<string | undefined>,
	): Promise<RuntimeToolResult | DeferredResult>;
	/** 重启后仅由能按原身份重建结果门的装配提供，无此能力时禁止交付。 */
	restoreOperation?(name: string, callId: string): DeferredResult | undefined;
	authorizeOperation?(
		tool: RuntimeToolDefinition,
		input: unknown,
		signal: AbortSignal,
		target: string,
	): Promise<boolean>;
	takeContinuationKey?(): string | undefined;
	readonly effectSources?: readonly (readonly (string | undefined)[])[];
	stagedTool?(callId: string): unknown;
	restoreTools?(
		receipts: readonly { toolName: string; callId: string; payload: unknown; details: unknown }[],
		consumed: (key: string) => boolean,
	): void;
	committedTool?(turnId: string, toolCallId: string): void;
}
export interface DurableProduct {
	acquire(context: RuntimeSnapshotAcquireContext): Promise<DurableProductLease>;
	/** 只能按原版重绑，不得降级调用 acquire 读取当前版本。 */
	restore?(reference: BindingReference): Promise<DurableProductLease>;
}

type BindingReference = { snapshot: string; model: string; policy: string; turnId: string };
export type EffectProof = { task: TaskId; generation: TaskId; callId: string; toolName: string; payload: JsonValue };
export const turnBinding = defineDoc<BindingReference & { effects?: EffectProof[] }>({
	kind: "tengen.binding",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ snapshot: "", model: "", policy: "", turnId: "" }),
	checkpointWhen: () => true,
});

function contextMessages(input: SessionInput) {
	return [...(input.context ?? []), ...(input.trailingContext ?? [])].flatMap((record): UserMessage[] =>
		record.modelVisible
			? [{ role: "user", content: record.content, timestamp: record.timestamp ?? input.message.timestamp }]
			: [],
	);
}

export class ProductTurn {
	readonly deferred = new Map<TaskId, DeferredResult>();
	private readonly prepared = new Map<string, SessionInput>();
	private started = false;
	private preparation?: AgentRunPreparationResult;
	private frame?: ModelCallFrame;
	private view?: Context;
	private disposed = false;
	constructor(
		readonly lease: DurableProductLease,
		readonly sessionId: string,
		private readonly operations?: DurableOperations,
	) {}

	async persist(tx: Tx, id: ConversationId, revision: string, turnId: string) {
		const state = await tx.doc(turnBinding, id);
		delete state.effects;
		Object.assign(state, this.reference(revision, turnId));
	}
	reference(revision: string, turnId: string): BindingReference {
		const {
			snapshot,
			modelBinding: { model },
		} = this.lease;
		if (!snapshot.id) throw new Error("Missing snapshot identity");
		const policy = createHash("sha256")
			.update(
				JSON.stringify([
					revision,
					snapshot.id,
					snapshot.tokenBudget,
					snapshot.reservedOutputTokens,
					this.catalog().map((t) => [t.name, t.inputSchema]),
					...(this.lease.effectSources ? [this.lease.effectSources] : []),
					// 受管声明不能在重开时被移除，或被同名新代次替换后绕过原结果门。
					...(this.operations?.tools.flatMap(({ name, plugin, target }) =>
						plugin ? [[name, target, plugin.pluginId, plugin.toolId, plugin.activationId]] : [],
					) ?? []),
				]),
			)
			.digest("hex");
		return { snapshot: snapshot.id, model: `${model.provider}/${model.id}`, policy, turnId };
	}
	catalog() {
		return this.lease.catalog ?? [...this.lease.snapshot.tools.values()];
	}
	check() {
		if (this.disposed || this.lease.revoked?.aborted) throw new Error("Turn binding revoked");
	}
	async release() {
		if (this.disposed) return;
		this.disposed = true;
		this.deferred.clear();
		await this.lease.release();
	}
	async prepare(
		turnId: string,
		messages: Message[],
		requests: readonly (RuntimeTurnPrompt | undefined)[],
		signal: AbortSignal,
		createdAt: number,
	) {
		this.view = undefined;
		this.frame = undefined;
		this.check();
		const { snapshot, modelBinding } = this.lease;
		const common = { sessionId: this.sessionId, turnId, modelBinding, signal };
		for (const request of requests) {
			if (!request) continue;
			const key = request.messageId;
			if (!key || this.prepared.has(key)) continue;
			const prepared = await snapshot.inputRequestPreparer?.prepare(
				{ payload: request, displayText: request.text, messageId: key },
				{ ...common, queueing: this.prepared.size > 0 },
			);
			if (prepared?.action === "handled") throw new Error("Prompt handled without model admission");
			if (!prepared && (request.promptRef || request.attachments?.length))
				throw new Error("Missing product input preparer");
			this.prepared.set(
				key,
				prepared?.input ?? {
					messageId: key,
					context: request.context,
					message: {
						role: "user",
						content: [{ type: "text", text: request.text }, ...(request.images ?? [])],
						timestamp: Date.now(),
					},
				},
			);
		}
		const inputs = [...this.prepared.values()];
		const input = inputs[0];
		// 只替换本轮用户消息的模型视图，不能改写原始 Entry 或把隐藏上下文投给 UI。
		let index = requests.length - 1;
		for (let i = messages.length - 1; i >= 0 && index >= 0; i--) {
			const current = messages[i];
			if (current.role !== "user") continue;
			const original = requests[index--];
			if (!original?.messageId) continue;
			const value = this.prepared.get(original.messageId);
			if (!value) throw new Error("Missing prepared input");
			messages.splice(
				i,
				1,
				...contextMessages({ ...value, trailingContext: [] }),
				value.message,
				...contextMessages({ ...value, context: [] }),
			);
		}
		const providers = await Promise.all(
			snapshot.contextProviders.map((provider) =>
				provider.provide(
					{
						sessionId: this.sessionId,
						turnId,
						input,
						conversation: {
							sessionId: this.sessionId,
							createdAt,
							version: messages.length,
							messages: structuredClone(messages),
							events: [],
						},
					},
					signal,
				),
			),
		);
		messages.unshift(...providers.flat());
		const frame = await resolveModelCallFrame(snapshot, { ...common, input, messages });
		if (!this.started && input) {
			this.preparation = await snapshot.agentRunPreparer?.prepare({
				...common,
				input,
				messages,
				resolveSystemPrompt: async () => composeModelCallSystemPrompt(frame),
			});
			this.started = true;
		}
		if (this.preparation?.context && input) {
			const source = messages.indexOf(input.message);
			if (source >= 0)
				messages.splice(
					source + 1 + contextMessages({ ...input, context: [] }).length,
					0,
					...contextMessages({ message: input.message, context: this.preparation.context }),
				);
		}
		const transformed =
			(await snapshot.modelCallContextTransformer?.transform({ ...common, messages }, signal)) ?? messages;
		const finalized =
			(await snapshot.modelCallMessageFinalizer?.finalize({ ...common, messages: transformed }, signal)) ??
			transformed;
		this.check();
		signal.throwIfAborted();
		this.frame = frame;
		this.view = {
			messages: [...finalized],
			systemPrompt: composeModelCallSystemPrompt({
				instructions: this.preparation?.instructionOverride ?? frame.instructions,
			}),
		};
	}
	activeNames() {
		return [...(this.frame?.tools.keys() ?? [])];
	}
	request() {
		this.check();
		if (!this.view || !this.frame) throw new Error("Missing product request");
		return { ...this.view, tools: [...this.frame.tools.values()] };
	}
	tool(name: string) {
		this.check();
		return this.frame?.tools.get(name) ?? this.frame?.unlistedTools?.get(name);
	}
	async continuation(turnId: string, answer: Message, signal: AbortSignal) {
		this.check();
		const { snapshot, modelBinding } = this.lease;
		const result = await snapshot.continuationPolicy?.collect({
			sessionId: this.sessionId,
			turnId,
			modelBinding,
			signal,
			messages: [...(this.view?.messages ?? []), answer],
		});
		this.check();
		signal.throwIfAborted();
		const first = result?.[0];
		return first && ("message" in first ? first.message : first).content;
	}
}
