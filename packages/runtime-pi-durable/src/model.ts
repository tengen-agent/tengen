import { isJsonValue } from "@earendil-works/chord/json";
import {
	createAssistantMessageEventStream,
	createModels,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ToolCall as PiCall,
	type AssistantMessage as PiMessage,
	type Model as PiModel,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type ConversationId, configure, type Tx } from "@earendil-works/pi-durable";
import {
	AI_ERROR_CODES,
	type AIErrorDetails,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	createAssistantMessage,
	type SimpleStreamOptions,
	type ToolCall,
	Type,
} from "@tengen/ai";
import type { RuntimeTurnPrompt } from "@tengen/runtime-core";
import type { RuntimeTurnModelBinding } from "@tengen/runtime-core/kernel";
import type { SessionEvents } from "./events.js";
import type { DurableHostBinding } from "./ports.js";

export function assistantMessage(value: PiMessage): AssistantMessage {
	const { stopReason, content, usage, model, api, provider, timestamp } = value;
	if (stopReason === "pending" || stopReason === "deferred") throw new Error("Incomplete Durable assistant entry");
	const message: AssistantMessage = { role: "assistant", stopReason, content, usage, model, api, provider, timestamp };
	const details = value.diagnostics?.find((d) => d.type === "tengen.failure")?.details;
	const code = Object.values(AI_ERROR_CODES).find((c) => c === details?.code);
	if (code) {
		message.failure = { code, message: code, retryable: details?.retryable === true };
		message.errorMessage = code;
	}
	return message;
}

function request(transcript: TranscriptContext, { read }: DurableHostBinding): Context {
	const messages: Context["messages"] = [];
	let order: string[] = [];
	for (const value of transcript.messages) {
		if (value.role === "system") continue;
		if (value.role === "assistant") {
			order = value.content.flatMap((c) => (c.type === "toolCall" ? [c.id] : []));
			messages.push(assistantMessage(value));
		} else if (value.role === "toolResult") {
			let index = messages.length;
			while (index > 0) {
				const previous = messages[index - 1];
				if (previous.role !== "toolResult" || order.indexOf(previous.toolCallId) <= order.indexOf(value.toolCallId))
					break;
				index--;
			}
			messages.splice(index, 0, value);
		} else messages.push(value);
	}
	return {
		systemPrompt: getCurrentSystemPrompt(transcript.messages),
		messages,
		tools: getCurrentTools(transcript.messages).map(({ name, description }) => {
			if (name !== read.name) throw new Error("Unexpected Durable tool");
			return { name, description, parameters: Type.Unsafe(read.inputSchema) };
		}),
	};
}

function checkedCall(call: ToolCall): PiCall {
	const args: PiCall["arguments"] = {};
	for (const [key, value] of Object.entries(call.arguments)) {
		if (!isJsonValue(value)) throw new Error("Invalid tool arguments");
		Object.defineProperty(args, key, { value, enumerable: true });
	}
	return {
		type: "toolCall",
		id: call.id,
		name: call.name,
		arguments: args,
		...(call.thoughtSignature && { thoughtSignature: call.thoughtSignature }),
	};
}

function response(value: AssistantMessage, failure?: AIErrorDetails): PiMessage {
	const { timestamp, usage, stopReason, model, provider, api } = value;
	return {
		role: "assistant",
		timestamp,
		usage,
		stopReason,
		model,
		provider,
		api,
		content: value.content.map((c) => (c.type === "toolCall" ? checkedCall(c) : c)),
		// Pi 1.10 根据错误文本分类，只把已核实可重试且没有输出的限流暴露给重试策略。
		...(failure && {
			errorMessage: failure.retryable ? "rate limited" : "host request rejected",
			diagnostics: [
				{ type: "tengen.failure", timestamp, details: { code: failure.code, retryable: failure.retryable } },
			],
		}),
	};
}

// 外部凭证源不一定响应 AbortSignal。取消时必须退出 Pi 串行事务，迟到结果不再准入。
async function interruptible<T>(work: Promise<T> | T, signal: AbortSignal): Promise<T> {
	let cancel!: () => void;
	const stopped = new Promise<never>((_, reject) => {
		cancel = () => reject(signal.reason);
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) cancel();
	});
	try {
		return await Promise.race([work, stopped]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

export class ModelBridge {
	models = createModels();
	private lifetime?: AbortController;
	private index = 0;
	private retryUsed = false;
	contextWindow = 0;
	private preparing?: AbortController;
	cancelPreparation() {
		this.preparing?.abort();
	}
	constructor(
		private readonly host: DurableHostBinding,
		private readonly events: SessionEvents,
		private readonly turn: () => string | undefined,
	) {}

	async begin(
		tx: Tx,
		id: ConversationId,
		prompt?: RuntimeTurnPrompt,
		signal?: AbortSignal,
		reason: "turn" | "manual_compaction" = "turn",
	) {
		const { host } = this;
		const lifetime = new AbortController();
		this.preparing = lifetime;
		const admission = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
		let binding: RuntimeTurnModelBinding;
		try {
			binding = await interruptible(
				host.model.bind({
					sessionId: host.sessionId,
					operationId: crypto.randomUUID(),
					// 消息携带的覆盖只作用于本 Turn。切换默认值由 modelController 显式发布。
					reason: prompt?.modelKey || prompt?.reasoning ? "preview" : reason,
					signal: admission,
					request: prompt && {
						payload: prompt,
						displayText: prompt.text,
						model: { key: prompt.modelKey, reasoning: prompt.reasoning },
					},
				}),
				admission,
			);
			if (!(await interruptible(binding.credential?.resolve(), admission))) throw new Error("Missing credential");
		} catch {
			admission.throwIfAborted();
			throw new Error("Durable model or credential unavailable");
		} finally {
			this.preparing = undefined;
		}
		admission.throwIfAborted();
		this.lifetime = lifetime;
		this.index = 0;
		this.retryUsed = false;
		this.contextWindow = binding.model.contextWindow;
		const { provider, id: modelId, api, name, reasoning, input, cost, contextWindow, maxTokens } = binding.model;
		// 只发布无网络能力的描述；真实端点、headers、代理和凭证留在闭包中。
		if (!maxTokens) throw new Error("Missing Durable model output budget");
		const model: PiModel<string> = {
			provider,
			id: modelId,
			api,
			name,
			reasoning,
			input,
			cost,
			contextWindow,
			maxTokens,
			baseUrl: "https://host.invalid",
		};
		const models = createModels();
		const stream = (
			_model: PiModel<string>,
			transcript: TranscriptContext,
			options?: Pick<SimpleStreamOptions, "signal" | "maxTokens" | "cacheRetention">,
		) =>
			this.forward(
				binding,
				transcript,
				AbortSignal.any([lifetime.signal, ...(options?.signal ? [options.signal] : [])]),
				options?.maxTokens,
				options?.cacheRetention,
			);
		models.setProvider({
			id: provider,
			name,
			auth: { apiKey: { name: "Host", resolve: async () => ({ auth: {} }) } },
			getModels: () => [model],
			stream,
			streamSimple: stream,
		});
		this.models = models;
		await configure(tx, id, { model: { provider, modelId } });
	}

	end(abort = false) {
		if (abort) this.lifetime?.abort();
		this.lifetime = undefined;
		this.models = createModels();
	}

	private forward(
		binding: RuntimeTurnModelBinding,
		transcript: TranscriptContext,
		signal: AbortSignal,
		maxTokens?: number,
		cacheRetention?: SimpleStreamOptions["cacheRetention"],
	) {
		const stream = createAssistantMessageEventStream();
		const turnId = this.turn();
		const modelCallIndex = this.index++;
		const { model } = binding;
		const emit = (event: AssistantMessageEvent) => {
			if (turnId && turnId === this.turn())
				this.events.emit({ ...event, channel: "assistant", turnId, modelCallIndex });
		};
		let partial = createAssistantMessage({ provider: model.provider, model: model.id, api: model.api });
		let output = false;
		const fail = (reason: "aborted" | "error", details?: AIErrorDetails) => {
			const code =
				reason === "aborted"
					? AI_ERROR_CODES.ABORTED
					: (Object.values(AI_ERROR_CODES).find((c) => c === details?.code) ??
						AI_ERROR_CODES.STREAM_PROTOCOL_FAILED);
			const retryable =
				code === AI_ERROR_CODES.RATE_LIMITED &&
				details?.retryable === true &&
				details.retryAfterMs === undefined &&
				!this.retryUsed &&
				!output &&
				!partial.content.length;
			if (retryable) this.retryUsed = true;
			const failure = { code, retryable, message: code };
			const error = response({ ...partial, stopReason: reason }, failure);
			emit({ type: "error", reason, error: assistantMessage(error), failure });
			stream.push({ type: "error", reason, error });
		};
		const run = async () => {
			signal.throwIfAborted();
			const apiKey = await interruptible(binding.credential?.resolve(), signal);
			signal.throwIfAborted();
			if (!apiKey)
				return fail("error", {
					code: AI_ERROR_CODES.AUTHENTICATION_FAILED,
					retryable: false,
					message: "Credential revoked",
				});
			const options: SimpleStreamOptions = {
				signal,
				apiKey,
				sessionId: this.host.sessionId,
				reasoning: binding.reasoning,
				maxRetries: 0,
				maxTokens,
				cacheRetention,
			};
			const context = request(transcript, this.host);
			if (turnId) this.events.emit({ type: "model.request.started", turnId, modelCallIndex });
			signal.throwIfAborted();
			const source = this.host.stream(model, context, options);
			// 即使传输忽略取消，也不能让等待下一个增量的 Harness 永久挂起。
			const cancel = () => source.end();
			signal.addEventListener("abort", cancel, { once: true });
			try {
				signal.throwIfAborted();
				for await (const event of source) {
					if (event.type === "error") {
						if (event.error.content.length || !partial.content.length) partial = event.error;
						return fail(event.reason, event.failure ?? event.error.failure);
					}
					if (signal.aborted) return fail("aborted");
					if (event.type === "done") {
						const message = response(event.message);
						const ids = message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
						if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length)
							throw new Error("Invalid tool call identity");
						emit({ type: "done", reason: event.reason, message: assistantMessage(message) });
						stream.push({ type: "done", reason: event.reason, message });
						return;
					}
					partial = event.partial;
					output ||= event.type !== "start";
					const converted = response(partial);
					emit({ ...event, partial: assistantMessage(converted) });
					if (event.type === "toolcall_end")
						stream.push({ ...event, partial: converted, toolCall: checkedCall(event.toolCall) });
					else stream.push({ ...event, partial: converted });
				}
				throw new Error("Missing model terminal");
			} finally {
				signal.removeEventListener("abort", cancel);
			}
		};
		void run().catch(() => {
			partial = { ...partial, content: partial.content.filter((c) => c.type !== "toolCall") };
			fail(signal.aborted ? "aborted" : "error");
		});
		return stream;
	}
}
