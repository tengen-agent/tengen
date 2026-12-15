import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { azureOpenAIResponsesAdapter, streamAzureOpenAIResponses } from "../src/providers/azure-openai-responses.js";
import { openAIResponsesAdapter, streamOpenAIResponses } from "../src/providers/openai-responses.js";
import type { ModelStreamResponse } from "../src/runtime/language-model-adapter.js";
import { streamModel } from "../src/runtime/stream-model.js";
import {
	createControlledSseResponse,
	createProviderTestTransport,
	emptySseResponse,
	errorResponse,
	sseResponse,
} from "../src/testing/provider-test-transport.js";
import type { Api, AssistantMessage, AssistantMessageEvent, Context, FetchFunction, Model } from "../src/types.js";
import type { AssistantMessageEventStream } from "../src/utils/event-stream.js";

interface ResponsesFamilyFixture {
	readonly api: Api;
	readonly model: Model<Api>;
	stream(fetch: FetchFunction, signal?: AbortSignal): Promise<ModelStreamResponse>;
	legacy(fetch: FetchFunction): AssistantMessageEventStream;
}

const context: Context = {
	systemPrompt: "Be concise.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
	tools: [
		{
			name: "lookup",
			description: "Look up a value",
			parameters: Type.Object({ query: Type.String() }),
		},
	],
};

const openAIModel = createModel("openai-responses", "openai", "https://provider.test/v1");
const azureModel = createModel("azure-openai-responses", "azure-openai-responses", "https://azure.test/openai/v1");

const fixtures: readonly ResponsesFamilyFixture[] = [
	{
		api: "openai-responses",
		model: openAIModel,
		stream: (fetch, signal) =>
			openAIResponsesAdapter.stream({
				model: openAIModel,
				context,
				options: { apiKey: "test", fetch, signal },
			}),
		legacy: (fetch) => streamOpenAIResponses(openAIModel, context, { apiKey: "test", fetch }),
	},
	{
		api: "azure-openai-responses",
		model: azureModel,
		stream: (fetch, signal) =>
			azureOpenAIResponsesAdapter.stream({
				model: azureModel,
				context,
				options: { apiKey: "test", azureBaseUrl: azureModel.baseUrl, fetch, signal },
			}),
		legacy: (fetch) =>
			streamAzureOpenAIResponses(azureModel, context, {
				apiKey: "test",
				azureBaseUrl: azureModel.baseUrl,
				fetch,
			}),
	},
];

for (const fixture of fixtures) {
	describe(`${fixture.api} native adapter`, () => {
		it("streams text, usage, lifecycle, and request payload", async () => {
			const transport = createProviderTestTransport([responsesSse(textEvents())]);
			const response = await fixture.stream(transport.fetch);
			const events = await collectEvents(response.events);
			const result = await response.result;

			expect(textOf(result)).toBe("hello");
			expect(result).toMatchObject({ api: fixture.api, stopReason: "stop" });
			expect(result.usage).toMatchObject({
				input: 3,
				output: 2,
				totalTokens: 5,
				cacheUsageReporting: "read-only",
			});
			expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
			expect(transport.requests).toHaveLength(1);
			expect(JSON.parse(transport.requests[0]?.body ?? "{}")).toMatchObject({ stream: true });
		});

		it("streams tool arguments and returns toolUse", async () => {
			const transport = createProviderTestTransport([responsesSse(toolEvents())]);
			const response = await fixture.stream(transport.fetch);
			const events = await collectEvents(response.events);
			const result = await response.result;
			const toolCall = result.content.find((block) => block.type === "toolCall");

			expect(toolCall).toMatchObject({
				id: "call-1|fc-1",
				name: "lookup",
				arguments: { query: "test" },
			});
			expect(result.stopReason).toBe("toolUse");
			expect(events.map((event) => event.type)).toContain("toolcall_delta");
			expect(events.map((event) => event.type)).toContain("toolcall_end");
		});

		it("rejects malformed wire payloads through the native failure channel", async () => {
			const transport = createProviderTestTransport([
				responsesSse([{ type: "response.output_text.delta", output_index: 0, delta: 42 }]),
			]);
			const response = await fixture.stream(transport.fetch);
			const settled = await settleResponse(response);

			expect(settled.eventError).toMatchObject({ code: "AI_RESPONSE_VALIDATION_FAILED" });
			expect(settled.resultError).toMatchObject({ code: "AI_RESPONSE_VALIDATION_FAILED" });
		});

		it("rejects streams that end without a terminal response", async () => {
			const transport = createProviderTestTransport([
				responsesSse([{ type: "response.created", response: { status: "in_progress" } }]),
			]);
			const response = await fixture.stream(transport.fetch);
			const settled = await settleResponse(response);

			expect(settled.eventError).toMatchObject({ code: "AI_STREAM_PROTOCOL_FAILED" });
			expect(settled.resultError).toMatchObject({ code: "AI_STREAM_PROTOCOL_FAILED" });
		});

		it("rejects an empty provider stream", async () => {
			const transport = createProviderTestTransport([emptySseResponse()]);
			const response = await fixture.stream(transport.fetch);
			const settled = await settleResponse(response);

			expect(settled.eventError).toMatchObject({
				code: "AI_STREAM_PROTOCOL_FAILED",
				metadata: { reason: "empty_provider_stream" },
			});
			expect(settled.resultError).toMatchObject({ code: "AI_STREAM_PROTOCOL_FAILED" });
		});

		it("returns a successful length terminal for response.incomplete", async () => {
			const transport = createProviderTestTransport([responsesSse(incompleteEvents())]);
			const response = await fixture.stream(transport.fetch);
			const events = await collectEvents(response.events);
			const result = await response.result;

			expect(result.stopReason).toBe("length");
			expect(events.at(-1)).toMatchObject({ type: "done", reason: "length" });
		});

		it("rejects response.failed instead of producing completed(error)", async () => {
			const transport = createProviderTestTransport([responsesSse([failedEvent()])]);
			const response = await fixture.stream(transport.fetch);
			const settled = await settleResponse(response);

			expect(settled.eventError).toMatchObject({
				code: "AI_TRANSPORT_FAILED",
				message: "provider failed",
				providerCode: "provider_failed",
			});
			expect(settled.resultError).toMatchObject({
				code: "AI_TRANSPORT_FAILED",
				message: "provider failed",
				providerCode: "provider_failed",
				retryable: false,
			});
		});

		it("marks transient upstream response.failed as retryable so the caller can auto-retry", async () => {
			const transport = createProviderTestTransport([
				responsesSse([failedEvent("upstream_error", "Upstream request failed")]),
			]);
			const response = await fixture.stream(transport.fetch);
			const settled = await settleResponse(response);

			expect(settled.eventError).toMatchObject({
				code: "AI_TRANSPORT_FAILED",
				message: "Upstream request failed",
				providerCode: "upstream_error",
				retryable: true,
			});
			expect(settled.resultError).toMatchObject({
				code: "AI_TRANSPORT_FAILED",
				providerCode: "upstream_error",
				retryable: true,
			});
		});

		it("maps HTTP errors without converting them into successful results", async () => {
			const transport = createProviderTestTransport([
				errorResponse(400, { error: { type: "invalid_request_error", message: "bad request" } }),
			]);
			const response = await fixture.stream(transport.fetch);
			const settled = await settleResponse(response);

			expect(settled.eventError).toMatchObject({
				code: "AI_INVALID_REQUEST",
				message: "bad request",
				statusCode: 400,
				providerCode: "invalid_request_error",
			});
			expect(settled.resultError).toMatchObject({
				code: "AI_INVALID_REQUEST",
				message: "bad request",
				statusCode: 400,
				providerCode: "invalid_request_error",
			});
		});

		it("settles an already aborted call without touching transport", async () => {
			const controller = new AbortController();
			controller.abort();
			const transport = createProviderTestTransport([responsesSse(textEvents())]);
			const response = await fixture.stream(transport.fetch, controller.signal);
			const settled = await settleResponse(response);

			expect(settled.eventError).toMatchObject({ code: "AI_ABORTED" });
			expect(settled.resultError).toMatchObject({ code: "AI_ABORTED" });
			expect(transport.requests).toHaveLength(0);
		});

		it("preserves the legacy error terminal only at the compatibility boundary", async () => {
			const transport = createProviderTestTransport([emptySseResponse()]);
			const stream = fixture.legacy(transport.fetch);
			const events: AssistantMessageEvent[] = [];
			for await (const event of stream) events.push(event);
			const result = await stream.result();

			expect(result.stopReason).toBe("error");
			expect(events.at(-1)?.type).toBe("error");
		});
	});
}

describe("Responses family streaming laws", () => {
	it("uses the native adapters through the default registry", async () => {
		for (const fixture of fixtures) {
			const transport = createProviderTestTransport([
				responsesSse([{ type: "response.output_text.delta", output_index: 0, delta: 42 }]),
			]);
			const response = await streamModel({
				model: fixture.model,
				context,
				options: {
					apiKey: "test",
					fetch: transport.fetch,
					transport: "sse",
				},
			});
			const settled = await settleResponse(response);

			expect(settled.resultError).toMatchObject({ code: "AI_RESPONSE_VALIDATION_FAILED" });
		}
	});

	it("routes interleaved deltas by output_index", async () => {
		const transport = createProviderTestTransport([responsesSse(interleavedEvents())]);
		const response = await openAIResponsesAdapter.stream({
			model: openAIModel,
			context,
			options: { apiKey: "test", fetch: transport.fetch },
		});
		const result = await response.result;

		expect(result.content).toMatchObject([
			{ type: "text", text: "hello" },
			{ type: "toolCall", name: "lookup", arguments: { query: "test" } },
		]);
	});

	it("routes interleaved compatible-gateway events by item_id when output_index is omitted", async () => {
		const transport = createProviderTestTransport([responsesSse(interleavedEventsWithoutOutputIndexes())]);
		const response = await openAIResponsesAdapter.stream({
			model: openAIModel,
			context,
			options: { apiKey: "test", fetch: transport.fetch },
		});
		const result = await response.result;

		expect(result.content).toMatchObject([
			{ type: "text", text: "hello" },
			{ type: "toolCall", name: "lookup", arguments: { query: "test" } },
		]);
	});

	it("streams reasoning_text content parts under reasoning output items", async () => {
		const reasoningItem = {
			type: "reasoning",
			id: "rs-1",
			status: "completed",
			summary: [],
			content: [{ type: "reasoning_text", text: "first step. second step." }],
		};
		const transport = createProviderTestTransport([
			responsesSse([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "reasoning", id: "rs-1", status: "in_progress", summary: [], content: [] },
				},
				{
					type: "response.content_part.added",
					item_id: "rs-1",
					output_index: 0,
					content_index: 0,
					part: { type: "reasoning_text", text: "" },
				},
				{
					type: "response.reasoning_text.delta",
					item_id: "rs-1",
					output_index: 0,
					content_index: 0,
					delta: "first step. ",
				},
				{
					type: "response.reasoning_text.delta",
					item_id: "rs-1",
					output_index: 0,
					content_index: 0,
					delta: "second step.",
				},
				{
					type: "response.reasoning_text.done",
					item_id: "rs-1",
					output_index: 0,
					content_index: 0,
					text: "first step. second step.",
				},
				{
					type: "response.content_part.done",
					item_id: "rs-1",
					output_index: 0,
					content_index: 0,
					part: { type: "reasoning_text", text: "first step. second step." },
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: reasoningItem,
				},
				messageAdded(1, "msg-1"),
				{
					type: "response.content_part.added",
					item_id: "msg-1",
					output_index: 1,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				},
				{ type: "response.output_text.delta", item_id: "msg-1", output_index: 1, content_index: 0, delta: "v1.2" },
				messageDone(1, "msg-1", "v1.2"),
				completedEvent(),
			]),
		]);
		const response = await openAIResponsesAdapter.stream({
			model: { ...openAIModel, reasoning: true },
			context,
			options: { apiKey: "test", fetch: transport.fetch },
		});
		const events = await collectEvents(response.events);
		const result = await response.result;

		expect(events.map((event) => event.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(result.content).toEqual([
			{
				type: "thinking",
				thinking: "first step. second step.",
				thinkingSignature: JSON.stringify(reasoningItem),
			},
			{ type: "text", text: "v1.2", textSignature: "msg-1" },
		]);
		expect(result.stopReason).toBe("stop");
	});

	it("still rejects content_part.added when part type mismatches target output item", async () => {
		const transport = createProviderTestTransport([
			responsesSse([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "reasoning", id: "rs-1", status: "in_progress", summary: [] },
				},
				{
					type: "response.content_part.added",
					item_id: "rs-1",
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "" },
				},
				completedEvent(),
			]),
		]);
		const response = await openAIResponsesAdapter.stream({
			model: { ...openAIModel, reasoning: true },
			context,
			options: { apiKey: "test", fetch: transport.fetch },
		});
		const settled = await settleResponse(response);

		expect(settled.resultError).toMatchObject({
			code: "AI_STREAM_PROTOCOL_FAILED",
			message: "response.content_part.added targeted the wrong output item",
		});
	});

	it("does not leak host OpenAI org/project env vars or Azure baseUrl env vars to custom endpoints", async () => {
		const previousOrg = process.env.OPENAI_ORG_ID;
		const previousProject = process.env.OPENAI_PROJECT_ID;
		const previousAzureBaseUrl = process.env.AZURE_OPENAI_BASE_URL;
		const previousAzureResource = process.env.AZURE_OPENAI_RESOURCE_NAME;
		process.env.OPENAI_ORG_ID = "org-leaked";
		process.env.OPENAI_PROJECT_ID = "proj-leaked";
		process.env.AZURE_OPENAI_BASE_URL = "https://leaked-env.openai.azure.com/openai/v1";
		process.env.AZURE_OPENAI_RESOURCE_NAME = "leaked-resource";
		try {
			const openAITransport = createProviderTestTransport([responsesSse(textEvents())]);
			const openAIResponse = await openAIResponsesAdapter.stream({
				model: { ...openAIModel, provider: "ds", baseUrl: "https://ds.example.com/v1" },
				context,
				options: { apiKey: "custom-ds-key", fetch: openAITransport.fetch },
			});
			await openAIResponse.result;
			const openAIHeaders = new Headers(openAITransport.requests[0]?.headers);
			expect(openAIHeaders.get("authorization")).toBe("Bearer custom-ds-key");
			expect(openAIHeaders.get("openai-organization")).toBeNull();
			expect(openAIHeaders.get("openai-project")).toBeNull();

			const azureTransport = createProviderTestTransport([responsesSse(textEvents())]);
			const azureResponse = await azureOpenAIResponsesAdapter.stream({
				model: { ...azureModel, baseUrl: "https://custom-azure.example.com/openai/v1" },
				context,
				options: { apiKey: "custom-azure-key", fetch: azureTransport.fetch },
			});
			await azureResponse.result;
			expect(azureTransport.requests[0]?.url).toBe(
				"https://custom-azure.example.com/openai/v1/responses?api-version=v1",
			);
			const azureHeaders = new Headers(azureTransport.requests[0]?.headers);
			expect(azureHeaders.get("openai-organization")).toBeNull();
			expect(azureHeaders.get("openai-project")).toBeNull();
		} finally {
			if (previousOrg === undefined) delete process.env.OPENAI_ORG_ID;
			else process.env.OPENAI_ORG_ID = previousOrg;
			if (previousProject === undefined) delete process.env.OPENAI_PROJECT_ID;
			else process.env.OPENAI_PROJECT_ID = previousProject;
			if (previousAzureBaseUrl === undefined) delete process.env.AZURE_OPENAI_BASE_URL;
			else process.env.AZURE_OPENAI_BASE_URL = previousAzureBaseUrl;
			if (previousAzureResource === undefined) delete process.env.AZURE_OPENAI_RESOURCE_NAME;
			else process.env.AZURE_OPENAI_RESOURCE_NAME = previousAzureResource;
		}
	});

	it("still rejects a genuine output item type change", async () => {
		const transport = createProviderTestTransport([
			responsesSse([messageAdded(0, "msg-1"), toolDone(0), completedEvent()]),
		]);
		const response = await openAIResponsesAdapter.stream({
			model: openAIModel,
			context,
			options: { apiKey: "test", fetch: transport.fetch },
		});
		const settled = await settleResponse(response);

		expect(settled.resultError).toMatchObject({
			code: "AI_STREAM_PROTOCOL_FAILED",
			message: "Output item type changed while streaming",
		});
	});

	it("propagates cancellation after transport starts", async () => {
		for (const fixture of fixtures) {
			const controlled = createControlledSseResponse();
			const controller = new AbortController();
			const transport = createProviderTestTransport([
				(request) => {
					request.signal.addEventListener(
						"abort",
						() => controlled.fail(new DOMException("The operation was aborted", "AbortError")),
						{ once: true },
					);
					return controlled.response;
				},
			]);
			const response = await fixture.stream(transport.fetch, controller.signal);
			const iterator = response.events[Symbol.asyncIterator]();
			await expect(iterator.next()).resolves.toMatchObject({ value: { type: "start" } });

			controller.abort();
			const [eventResult, messageResult] = await Promise.allSettled([iterator.next(), response.result]);
			// Terminal error events are observable before the stream's result rejects.
			// Consumers that only need the failure can inspect this event; consumers
			// continuing iteration receive the same AI_ABORTED rejection afterwards.
			expect(eventResult).toMatchObject({
				status: "fulfilled",
				value: { done: false, value: { type: "error", reason: "aborted", error: { stopReason: "aborted" } } },
			});
			expect(messageResult).toMatchObject({ status: "rejected", reason: { code: "AI_ABORTED" } });
			await expect(iterator.next()).rejects.toMatchObject({ code: "AI_ABORTED" });
		}
	});
});

describe("Responses family request mapping", () => {
	it("preserves OpenAI cache, reasoning, service-tier, and pricing options", async () => {
		const model: Model<"openai-responses"> = {
			...openAIModel,
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		};
		let payload: unknown;
		const transport = createProviderTestTransport([responsesSse(textEvents("priority"))]);
		const response = await openAIResponsesAdapter.stream({
			model,
			context,
			options: {
				apiKey: "test",
				fetch: transport.fetch,
				sessionId: "session-1",
				cacheRetention: "long",
				reasoningEffort: "high",
				serviceTier: "priority",
				onPayload: (value) => {
					payload = value;
				},
			},
		});
		const result = await response.result;

		expect(payload).toMatchObject({
			prompt_cache_key: "session-1",
			prompt_cache_retention: "24h",
			reasoning: { effort: "high", summary: "auto" },
			include: ["reasoning.encrypted_content"],
			service_tier: "priority",
		});
		expect(result.usage.cost.total).toBeCloseTo(0.00001);
	});

	it("omits reasoning when effort is off/omitted on endpoints or models that do not declare none", async () => {
		const capturePayload = async (
			model: Model<"openai-responses">,
			reasoningEffort?: string,
		): Promise<Record<string, unknown>> => {
			let captured: unknown;
			const transport = createProviderTestTransport([responsesSse(textEvents("ok"))]);
			const response = await openAIResponsesAdapter.stream({
				model,
				context,
				options: {
					apiKey: "test",
					fetch: transport.fetch,
					...(reasoningEffort === undefined ? {} : { reasoningEffort }),
					onPayload: (value) => {
						captured = value;
					},
				},
			});
			await response.result;
			return captured as Record<string, unknown>;
		};

		const customLevelsNoNone: Model<"openai-responses"> = {
			...openAIModel,
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			reasoningLevels: ["low", "medium", "high"],
		};
		expect((await capturePayload(customLevelsNoNone)).reasoning).toBeUndefined();
		expect((await capturePayload(customLevelsNoNone, "off")).reasoning).toBeUndefined();

		const thirdPartyDefault: Model<"openai-responses"> = {
			...openAIModel,
			baseUrl: "https://proxy.example.test/v1",
			reasoning: true,
		};
		expect((await capturePayload(thirdPartyDefault)).reasoning).toBeUndefined();

		const officialDefault: Model<"openai-responses"> = {
			...openAIModel,
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
		};
		expect((await capturePayload(officialDefault, "off")).reasoning).toEqual({ effort: "none", summary: "auto" });

		const customLevelsWithNone: Model<"openai-responses"> = {
			...openAIModel,
			baseUrl: "https://proxy.example.test/v1",
			reasoning: true,
			reasoningLevels: ["none", "low", "high"],
		};
		expect((await capturePayload(customLevelsWithNone, "off")).reasoning).toEqual({
			effort: "none",
			summary: "auto",
		});
	});

	it("keeps Azure deployment and endpoint options outside the shared reducer", async () => {
		const model: Model<"azure-openai-responses"> = {
			...azureModel,
			name: "GPT-5 Test",
			reasoning: true,
		};
		let payload: unknown;
		const transport = createProviderTestTransport([responsesSse(textEvents())]);
		const response = await azureOpenAIResponsesAdapter.stream({
			model,
			context,
			options: {
				apiKey: "test",
				fetch: transport.fetch,
				azureBaseUrl: "https://resource.test/openai/v1",
				azureDeploymentName: "deployment-1",
				reasoningEffort: "high",
				onPayload: (value) => {
					payload = value;
				},
			},
		});
		await response.result;

		expect(payload).toMatchObject({
			model: "deployment-1",
			reasoning: { effort: "high", summary: "auto" },
			include: ["reasoning.encrypted_content"],
		});
		expect(transport.requests[0]?.url).toContain("resource.test");
	});
});

async function collectEvents(events: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const collected: AssistantMessageEvent[] = [];
	for await (const event of events) collected.push(event);
	return collected;
}

async function settleResponse(response: ModelStreamResponse): Promise<{ eventError: unknown; resultError: unknown }> {
	const [eventSettlement, resultSettlement] = await Promise.allSettled([
		collectEvents(response.events),
		response.result,
	]);
	return {
		eventError: eventSettlement.status === "rejected" ? eventSettlement.reason : undefined,
		resultError: resultSettlement.status === "rejected" ? resultSettlement.reason : undefined,
	};
}

function responsesSse(events: readonly unknown[]): Response {
	return sseResponse([...events.map((data) => ({ data })), { data: "[DONE]" }]);
}

function textEvents(serviceTier?: string): unknown[] {
	return [
		messageAdded(0, "msg-1"),
		{
			type: "response.content_part.added",
			output_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, delta: "hello" },
		messageDone(0, "msg-1", "hello"),
		completedEvent(serviceTier),
	];
}

function toolEvents(): unknown[] {
	return [
		toolAdded(0),
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"query":' },
		{
			type: "response.function_call_arguments.delta",
			output_index: 0,
			delta: '"test"}',
		},
		{
			type: "response.function_call_arguments.done",
			output_index: 0,
			arguments: '{"query":"test"}',
			name: "lookup",
		},
		toolDone(0),
		completedEvent(),
	];
}

function interleavedEvents(): unknown[] {
	return [
		messageAdded(0, "msg-1"),
		toolAdded(1),
		{ type: "response.output_text.delta", output_index: 0, delta: "hello" },
		{ type: "response.function_call_arguments.delta", output_index: 1, delta: '{"query":"test"}' },
		messageDone(0, "msg-1", "hello"),
		toolDone(1),
		completedEvent(),
	];
}

function interleavedEventsWithoutOutputIndexes(): unknown[] {
	return [
		withoutOutputIndex(messageAdded(0, "msg-1")),
		withoutOutputIndex(toolAdded(1)),
		{ type: "response.output_text.delta", item_id: "msg-1", delta: "hello" },
		{
			type: "response.function_call_arguments.delta",
			item_id: "fc-1",
			delta: '{"query":"test"}',
		},
		withoutOutputIndex(messageDone(0, "msg-1", "hello")),
		withoutOutputIndex(toolDone(1)),
		completedEvent(),
	];
}

function withoutOutputIndex(value: unknown): unknown {
	if (typeof value !== "object" || value === null) return value;
	const { output_index: _outputIndex, ...event } = value as Record<string, unknown>;
	return event;
}

function messageAdded(outputIndex: number, id: string): unknown {
	return {
		type: "response.output_item.added",
		output_index: outputIndex,
		item: { type: "message", id, role: "assistant", status: "in_progress", content: [] },
	};
}

function messageDone(outputIndex: number, id: string, text: string): unknown {
	return {
		type: "response.output_item.done",
		output_index: outputIndex,
		item: {
			type: "message",
			id,
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		},
	};
}

function toolAdded(outputIndex: number): unknown {
	return {
		type: "response.output_item.added",
		output_index: outputIndex,
		item: {
			type: "function_call",
			id: "fc-1",
			call_id: "call-1",
			name: "lookup",
			arguments: "",
			status: "in_progress",
		},
	};
}

function toolDone(outputIndex: number): unknown {
	return {
		type: "response.output_item.done",
		output_index: outputIndex,
		item: {
			type: "function_call",
			id: "fc-1",
			call_id: "call-1",
			name: "lookup",
			arguments: '{"query":"test"}',
			status: "completed",
		},
	};
}

function completedEvent(serviceTier?: string): unknown {
	return {
		type: "response.completed",
		response: {
			id: "response-1",
			object: "response",
			status: "completed",
			service_tier: serviceTier,
			output: [],
			usage: {
				input_tokens: 3,
				output_tokens: 2,
				total_tokens: 5,
				input_tokens_details: { cached_tokens: 0 },
			},
		},
	};
}

function incompleteEvents(): unknown[] {
	return [
		messageAdded(0, "msg-1"),
		messageDone(0, "msg-1", "partial"),
		{
			type: "response.incomplete",
			response: {
				id: "response-1",
				object: "response",
				status: "incomplete",
				output: [],
				usage: {
					input_tokens: 3,
					output_tokens: 2,
					total_tokens: 5,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		},
	];
}

function failedEvent(code = "provider_failed", message = "provider failed"): unknown {
	return {
		type: "response.failed",
		response: {
			id: "response-1",
			object: "response",
			status: "failed",
			output: [],
			error: { code, message },
		},
	};
}

function textOf(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function createModel<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	return {
		id: "test-model",
		name: "Test Model",
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000,
		maxTokens: 100,
	};
}
