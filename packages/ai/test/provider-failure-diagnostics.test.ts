import { describe, expect, it } from "vitest";
import {
	createAIErrorFromDetails,
	getAIErrorDetails,
	isAIErrorDetails,
	readAIRequestDiagnostics,
} from "../src/protocol/index.js";
import { normalizeProviderError } from "../src/provider-kit/index.js";
import { anthropicAdapter } from "../src/providers/anthropic.js";
import { azureOpenAIResponsesAdapter } from "../src/providers/azure-openai-responses.js";
import { openAICompletionsAdapter } from "../src/providers/openai-completions.js";
import { openAIResponsesAdapter } from "../src/providers/openai-responses.js";
import { createProviderTestTransport, errorResponse, sseResponse } from "../src/testing/provider-test-transport.js";
import type { AssistantMessageEvent, Model } from "../src/types.js";

const model = {
	api: "openai-responses",
	id: "test-model",
	name: "Test Model",
	provider: "gateway",
	baseUrl: "https://provider.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
} satisfies Model<"openai-responses">;

async function failRequest(
	response: Response,
	api:
		| "openai-responses"
		| "openai-completions"
		| "anthropic-messages"
		| "azure-openai-responses" = "openai-responses",
) {
	const transport = createProviderTestTransport([response]);
	const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 1 }] };
	const options = { apiKey: "test", fetch: transport.fetch };
	const invoke = () => {
		switch (api) {
			case "azure-openai-responses":
				return azureOpenAIResponsesAdapter.stream({
					model: { ...model, api },
					context,
					options: { ...options, azureBaseUrl: model.baseUrl },
				});
			case "anthropic-messages":
				return anthropicAdapter.stream({ model: { ...model, api }, context, options });
			case "openai-completions":
				return openAICompletionsAdapter.stream({ model: { ...model, api }, context, options });
			case "openai-responses":
				return openAIResponsesAdapter.stream({ model, context, options });
		}
	};
	const call = await invoke();
	const events: AssistantMessageEvent[] = [];
	const [result, stream] = await Promise.allSettled([
		call.result,
		(async () => {
			for await (const event of call.events) events.push(event);
		})(),
	]);
	const terminal = events.at(-1);
	if (result.status !== "rejected" || stream.status !== "rejected" || terminal?.type !== "error") {
		throw new Error("Expected an error terminal and rejected result and stream");
	}
	expect(stream.reason).toBe(result.reason);
	expect(terminal.error.failure).toEqual(terminal.failure);
	expect(transport.requests).toHaveLength(1);
	return terminal.failure;
}

const timeout = { code: "upstream_timeout", message: "Upstream timed out" };
const failed = { type: "response.failed", response: { status: "failed", error: timeout } };

describe("Provider failure diagnostics", () => {
	it.each(["openai-responses", "openai-completions", "anthropic-messages", "azure-openai-responses"] as const)(
		"preserves gateway timeouts across %s error events and rehydration",
		async (api) => {
			const failure = await failRequest(errorResponse(504, { error: timeout }), api);
			expect(failure).toMatchObject({
				code: "AI_TRANSPORT_FAILED",
				providerCode: "upstream_timeout",
				retryable: true,
				api,
				statusCode: 504,
				phase: "response",
				transport: "sse",
				faultLocation: "gateway",
			});
			if (!isAIErrorDetails(failure)) throw new Error("Missing failure details");
			expect(getAIErrorDetails(createAIErrorFromDetails(structuredClone(failure)))).toEqual(failure);
		},
	);

	it("does not count an invalid first event as a valid response", async () => {
		const failure = await failRequest(sseResponse([{ data: { choices: [] } }]));
		expect(failure).toMatchObject({ code: "AI_RESPONSE_VALIDATION_FAILED", phase: "decode", retryable: false });
		expect(failure?.firstEventMs).toBeUndefined();
	});

	it("rejects invalid cross-boundary values without copying unknown properties", () => {
		const original = { code: "AI_TRANSPORT_FAILED", message: "failed", retryable: true };
		expect(isAIErrorDetails(original)).toBe(true);
		const invalid = {
			...original,
			transport: "auto",
			faultLocation: "guess",
			api: "https://private.test",
			durationMs: Infinity,
			firstEventMs: -1,
			raw: "private",
		};
		expect(isAIErrorDetails(invalid)).toBe(false);
		expect(readAIRequestDiagnostics(invalid)).toEqual({});
	});
	it.each([
		["response.failed", failed],
		["error", { type: "error", ...timeout }],
	] as const)("recognizes a transient %s without an HTTP status", async (_, data) => {
		const failure = await failRequest(sseResponse([{ data }]));
		expect(failure).toMatchObject({ providerCode: timeout.code, retryable: true });
		expect(failure?.statusCode).toBeUndefined();
		expect(failure).toMatchObject({ phase: "stream", transport: "sse", faultLocation: "upstream" });
		expect(failure?.firstEventMs).toBeGreaterThanOrEqual(0);
		expect(failure?.durationMs).toBeGreaterThanOrEqual(failure?.firstEventMs ?? Infinity);
	});

	it("does not authorize replay after tool output starts", async () => {
		const data = {
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "" },
		};
		const failure = await failRequest(sseResponse([{ data }, { data: failed }]));
		expect(failure).toMatchObject({ providerCode: timeout.code, retryable: false });
	});

	it("does not infer a timeout or retry from an ambiguous provider code alone", async () => {
		const error = { code: "upstream_protocol_error", message: "Upstream returned an unsupported response." };
		const failure = await failRequest(errorResponse(502, { error }));
		expect(failure).toMatchObject({
			code: "AI_TRANSPORT_FAILED",
			statusCode: 502,
			faultLocation: "gateway",
			phase: "response",
			transport: "sse",
			api: model.api,
			providerCode: error.code,
			message: error.message,
			retryable: true,
		});
		expect(failure?.firstEventMs).toBeUndefined();
		expect(failure?.durationMs).toBeGreaterThanOrEqual(0);
		expect(normalizeProviderError({ error }, model).retryable).toBe(false);
	});

	it.each([408, 429, 502, undefined])("honors a non-replayable transport for status %s", (status) => {
		expect(normalizeProviderError({ status, error: timeout, retryable: false }, model).retryable).toBe(false);
	});
});
