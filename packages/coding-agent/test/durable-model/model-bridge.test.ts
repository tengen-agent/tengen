import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { isJsonValue } from "@earendil-works/chord/json";
import type {
	ToolCall as PiCall,
	AssistantMessage as PiMessage,
	Model as PiModel,
	Provider,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createModels,
	createAssistantMessageEventStream as createPiStream,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { AIErrorDetails, Api, AssistantMessage, Context, Model, StreamFunction, ToolCall } from "@tengen/ai";
import { AI_ERROR_CODES, createAssistantMessage, createAssistantMessageEventStream, Type } from "@tengen/ai";
import { expect, it } from "vitest";

const identity = { provider: "isolated", model: "recorded", api: "openai-responses" } as const;
const model: Model<Api> & PiModel<Api> = {
	api: identity.api,
	provider: identity.provider,
	id: identity.model,
	name: "Recorded",
	baseUrl: "https://example.invalid",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: false,
	contextWindow: 128_000,
	maxTokens: 4096,
};

// 只验证一个已知工具与文本记录的交集。遇到未覆盖的输入明确失败，不把任意 Pi 声明交给宿主。
function request(transcript: TranscriptContext): Context {
	return {
		systemPrompt: getCurrentSystemPrompt(transcript.messages),
		tools: getCurrentTools(transcript.messages).map(({ name, description }) => {
			assert.equal(name, "lookup");
			return { name, description, parameters: Type.Object({ key: Type.String() }) };
		}),
		messages: transcript.messages
			.filter((m) => m.role !== "system")
			.map((m) => {
				if (m.role !== "assistant") return m;
				const { stopReason } = m;
				assert.ok(stopReason !== "deferred" && stopReason !== "pending");
				return { ...m, stopReason };
			}),
	};
}

function checkedCall(call: ToolCall): PiCall {
	const args: PiCall["arguments"] = {};
	for (const [key, value] of Object.entries(call.arguments)) {
		assert.ok(isJsonValue(value));
		Object.defineProperty(args, key, { value, enumerable: true });
	}
	return { ...call, arguments: args };
}

function response(message: AssistantMessage, failure = message.failure): PiMessage {
	const { content, usage, stopReason, timestamp } = message;
	return {
		...identity,
		role: "assistant",
		content: content.map((block) => (block.type === "toolCall" ? checkedCall(block) : block)),
		usage,
		stopReason,
		timestamp,
		...(failure && {
			errorMessage: failure.code,
			diagnostics: [
				{ type: "tengen.failure", timestamp, details: { code: failure.code, retryable: failure.retryable } },
			],
		}),
	};
}

function bridge(source: StreamFunction) {
	const models = createModels();
	const stream = (_model: PiModel<string>, transcript: TranscriptContext, options?: { signal?: AbortSignal }) => {
		const output = createPiStream();
		async function forward() {
			// 供应商可在返回流之前同步抛错。原异常不能逸出到 Pi 的 Task 或提交记录。
			const input = source(model, request(transcript), { signal: options?.signal });
			for await (const event of input) {
				switch (event.type) {
					case "error":
						output.push({ type: "error", reason: event.reason, error: response(event.error, event.failure) });
						return;
					case "done":
						output.push({ ...event, message: response(event.message) });
						return;
					case "toolcall_end":
						output.push({ ...event, partial: response(event.partial), toolCall: checkedCall(event.toolCall) });
						break;
					default:
						output.push({ ...event, partial: response(event.partial) });
				}
			}
			throw new Error("Missing terminal event");
		}
		void forward().catch(() => {
			output.push({
				type: "error",
				reason: "error",
				error: response(createAssistantMessage(identity, { stopReason: "error" }), {
					code: AI_ERROR_CODES.STREAM_PROTOCOL_FAILED,
					retryable: false,
					message: "Invalid model stream",
				}),
			});
		});
		return output;
	};
	const provider: Provider = {
		id: identity.provider,
		name: model.name,
		auth: { apiKey: { name: "Host", resolve: async () => ({ auth: {} }) } },
		getModels: () => [model],
		stream,
		streamSimple: stream,
	};
	models.setProvider(provider);
	return models;
}

function recorded(answer: string | ToolCall) {
	const stream = createAssistantMessageEventStream();
	const message = createAssistantMessage(identity, { timestamp: 1700000000000 });
	message.usage = { ...message.usage, input: 7, output: 2, cacheRead: 4, totalTokens: 13 };
	stream.push({ type: "start", partial: { ...message, content: [] } });
	if (typeof answer === "string") {
		const empty: AssistantMessage = { ...message, content: [{ type: "text", text: "" }] };
		stream.push({ type: "text_start", contentIndex: 0, partial: empty });
		message.content.push({ type: "text", text: answer });
		stream.push({ type: "text_delta", contentIndex: 0, delta: answer, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: answer, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	} else {
		message.content.push(answer);
		message.stopReason = "toolUse";
		stream.push({
			type: "toolcall_start",
			contentIndex: 0,
			partial: { ...message, content: [{ ...answer, arguments: {} }] },
		});
		stream.push({
			type: "toolcall_delta",
			contentIndex: 0,
			delta: JSON.stringify(answer.arguments),
			partial: message,
		});
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: answer, partial: message });
		stream.push({ type: "done", reason: "toolUse", message });
	}
	return stream;
}

async function open(source: StreamFunction, effects: string[]) {
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "probe",
			tools: [
				defineTool({
					name: "lookup",
					description: "Lookup",
					parameters: obj({ key: str() }),
					execute: async ({ key }) => {
						effects.push(key);
						return { output: [{ type: "text", text: `found:${key}` }] };
					},
				}),
			],
		}),
	);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models: bridge(source),
			registry,
			settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } },
		},
		ctx,
	);
	try {
		const root = await harness.root(ctx, {
			agent: { model: { provider: identity.provider, modelId: identity.model } },
		});
		return { root, harness };
	} catch (error) {
		await harness.close(ctx);
		throw error;
	}
}

it("Models 经受控 Tengen 流提交工具结果、累计缓存用量并单独请求摘要", async () => {
	const effects: string[] = [];
	const requests: Context[] = [];
	const { root, harness } = await open((_, context) => {
		requests.push(context);
		if (requests.length === 1)
			return recorded({ type: "toolCall", id: "lookup-1", name: "lookup", arguments: { key: "abc" } });
		return recorded(requests.length === 4 ? "compact-result" : "answer");
	}, effects);
	try {
		for (const content of ["lookup", "follow-up"]) {
			const submitted = await root.submit({ type: "input", content }, ctx);
			expect(await submitted.wait(ctx)).toMatchObject({ status: "done" });
			await root.waitForIdle(ctx);
		}
		expect(requests[0].tools?.map((t) => t.name)).toEqual(["lookup"]);
		expect(requests[1].messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolCallId: "lookup-1",
			isError: false,
			content: [{ text: "found:abc" }],
		});
		expect(effects).toEqual(["abc"]);
		const task = await harness.waitForTask(await root.compact("retain-abc", ctx), ctx);
		expect(task.state.outcome.status).toBe("completed");
		await root.waitForIdle(ctx);
		expect(requests).toHaveLength(4);
		expect(JSON.stringify(requests[3].messages)).toContain("retain-abc");
		const history = await root.entries({ order: "ascending" }, 50, undefined, ctx);
		expect(history.items.filter((e) => e.kind === "pi.user")).toHaveLength(2);
		const summaries = history.items.filter((e) => e.kind === "pi.compaction");
		expect(summaries).toHaveLength(1);
		expect(JSON.stringify(summaries)).toContain("compact-result");
		expect((await harness.usage(ctx)).models["isolated/recorded"]).toMatchObject({
			input: 28,
			output: 8,
			cacheRead: 16,
			totalTokens: 52,
		});
	} finally {
		await harness.close(ctx);
	}
});

it("失败按不可重试错误结算，持久记录仅包含白名单诊断", async () => {
	let calls = 0;
	const failure: AIErrorDetails = {
		code: AI_ERROR_CODES.PERMISSION_DENIED,
		message: "private-body",
		retryable: false,
		responseBodyPreview: "private-body",
	};
	const { root, harness } = await open(() => {
		calls++;
		const stream = createAssistantMessageEventStream();
		stream.push({
			type: "error",
			reason: "error",
			failure,
			error: createAssistantMessage(identity, { stopReason: "error", errorMessage: failure.message }),
		});
		return stream;
	}, []);
	try {
		const result = await (await root.submit({ type: "input", content: "deny" }, ctx)).wait(ctx);
		expect(result).toMatchObject({ status: "unanswered", reason: "model_error" });
		const entries = await root.entries({}, 10, undefined, ctx);
		expect(JSON.stringify(entries)).not.toContain("private-body");
		expect(entries.items.find((e) => e.kind === "pi.assistant")?.model?.[0]).toMatchObject({
			stopReason: "error",
			diagnostics: [{ type: "tengen.failure", details: { code: failure.code, retryable: false } }],
		});
		expect(calls).toBe(1);
	} finally {
		await harness.close(ctx);
	}
});

it("同步抛错不会把供应商原文写进提交、任务和历史", async () => {
	const marker = "private-throw-marker";
	const { root, harness } = await open(() => {
		throw new Error(marker);
	}, []);
	try {
		const result = await (await root.submit({ type: "input", content: "throw" }, ctx)).wait(ctx);
		await root.waitForIdle(ctx);
		const entries = await root.entries({}, 10, undefined, ctx);
		const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: root.id }, 10), ctx);
		expect(tasks.items.length).toBeGreaterThan(0);
		expect(JSON.stringify({ result, entries, tasks }).includes(marker)).toBe(false);
		expect(result).toMatchObject({ status: "unanswered", reason: "model_error" });
		expect(entries.items.find((e) => e.kind === "pi.assistant")?.model?.[0]).toMatchObject({
			stopReason: "error",
			diagnostics: [
				{ type: "tengen.failure", details: { code: AI_ERROR_CODES.STREAM_PROTOCOL_FAILED, retryable: false } },
			],
		});
	} finally {
		await harness.close(ctx);
	}
});

it("中止活动生成会把取消送达 Tengen Provider，不会重新请求或执行工具", async () => {
	let started!: () => void;
	const active = new Promise<void>((resolve) => {
		started = resolve;
	});
	let calls = 0;
	let cancelled = 0;
	const effects: string[] = [];
	const { root, harness } = await open((_, _context, options) => {
		calls++;
		assert.ok(options?.signal);
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "start", partial: createAssistantMessage(identity) });
		options.signal.addEventListener(
			"abort",
			() => {
				cancelled++;
				stream.push({
					type: "error",
					reason: "aborted",
					error: createAssistantMessage(identity, { stopReason: "aborted" }),
				});
			},
			{ once: true },
		);
		started();
		return stream;
	}, effects);
	try {
		const submission = await root.submit({ type: "input", content: "cancel" }, ctx);
		await Promise.race([
			active,
			submission.wait(ctx).then(() => assert.fail("Generation ended before cancellation")),
		]);
		await root.abort(ctx);
		expect(await submission.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect({ calls, cancelled, effects }).toEqual({ calls: 1, cancelled: 1, effects: [] });
	} finally {
		await harness.close(ctx);
	}
});
