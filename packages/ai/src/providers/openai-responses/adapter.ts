import { getEnvApiKey } from "../../env-api-keys.js";
import {
	AIAbortedError,
	AIStreamProtocolError,
	type Api,
	type AssistantMessage,
	createAssistantMessage as createProtocolAssistantMessage,
} from "../../protocol/index.js";
import { resolveWebSocketRoute } from "../../provider-fetch.js";
import { normalizeProviderError, requireProviderCredential } from "../../provider-kit/index.js";
import { ProviderStreamDiagnostics } from "../../provider-kit/stream-errors.js";
import {
	failLanguageModelStream,
	type LanguageModelAdapter,
	LanguageModelStream,
	type ModelCallRequest,
	type ModelStreamResponse,
} from "../../runtime/language-model-adapter.js";
import { createModelCallMetadataFromMessage } from "../../runtime/model-call-result.js";
import type { Model, StreamOptions } from "../../types.js";
import { normalizeOpenAISdkError } from "../sdk-connection-errors.js";
import type { OpenAIResponsesStreamOptions } from "./events.js";
import { processResponsesStream } from "./events.js";
import type { OpenAIResponsesOptions } from "./options.js";
import {
	applyServiceTierPricing,
	buildOpenAIResponsesParams,
	createOpenAIResponsesClient,
	resolveOpenAIResponsesHeaders,
} from "./request.js";
import { runResponsesWebSocket } from "./websocket.js";

export interface ResponsesAdapterExecutionContext<
	TApi extends Api = Api,
	TOptions extends StreamOptions = StreamOptions,
> {
	readonly request: ModelCallRequest<TApi, TOptions>;
	beginRequest(transport: "sse" | "websocket"): void;
	consume(events: AsyncIterable<unknown>, options?: OpenAIResponsesStreamOptions): Promise<void>;
	readonly signal: AbortSignal | undefined;
	start(): void;
}

export type ResponsesAdapterExecutor<TApi extends Api, TOptions extends StreamOptions> = (
	context: ResponsesAdapterExecutionContext<TApi, TOptions>,
) => Promise<void>;

export const openAIResponsesAdapter = createResponsesAdapter<"openai-responses", OpenAIResponsesOptions>(
	"openai-responses",
	async ({ request, signal, beginRequest, start, consume }) => {
		const { model, context, options } = request;
		const apiKey = requireProviderCredential(
			model,
			options?.apiKey || getEnvApiKey(model.provider),
			"OpenAI API key is required. Set OPENAI_API_KEY environment variable or pass it as an argument.",
		);
		const params = buildOpenAIResponsesParams(model, context, options);
		const streamOptions = {
			serviceTier: options?.serviceTier,
			applyServiceTierPricing,
		};

		const client = createOpenAIResponsesClient(model, context, apiKey, options);
		const transport = options?.transport ?? (model.transportPreference === "prefer-websocket" ? "auto" : "sse");
		if (transport !== "sse") {
			const route = resolveWebSocketRoute(model, options?.fetch);
			if (!route && transport === "websocket")
				throw new Error("WebSocket cannot use the configured fetch transport");
			if (route) {
				const { stream: _stream, background: _background, ...body } = params;
				const payload = { type: "response.create" as const, ...body };
				beginRequest("websocket");
				const handled = await runResponsesWebSocket(
					{
						client,
						provider: model.provider,
						headers: resolveOpenAIResponsesHeaders(model, context, options),
						sessionId: options?.sessionId,
						signal,
						proxyUrl: route.proxyUrl,
						owner: route.owner,
						onPayload: options?.onPayload,
					},
					payload,
					transport === "auto",
					start,
					(events) => consume(events, streamOptions),
				);
				if (handled) return;
			}
		}
		signal?.throwIfAborted();
		options?.onPayload?.(params);
		beginRequest("sse");
		const providerStream = await client.responses.create(params, signal ? { signal } : undefined);
		start();
		await consume(providerStream, streamOptions);
	},
	normalizeOpenAISdkError,
);

export function createResponsesAdapter<TApi extends Api, TOptions extends StreamOptions>(
	api: TApi,
	execute: ResponsesAdapterExecutor<TApi, TOptions>,
	normalizeError: typeof normalizeProviderError = normalizeProviderError,
): LanguageModelAdapter<TApi, TOptions> {
	return {
		api,
		capabilities: {
			streaming: true,
			tools: true,
			structuredOutput: true,
			reasoning: true,
			parallelToolCalls: true,
		},
		async stream(request) {
			return createResponsesModelStream(request, execute, normalizeError);
		},
	};
}

function createResponsesModelStream<TApi extends Api, TOptions extends StreamOptions>(
	request: ModelCallRequest<TApi, TOptions>,
	execute: ResponsesAdapterExecutor<TApi, TOptions>,
	normalizeError: typeof normalizeProviderError,
): ModelStreamResponse {
	const stream = new LanguageModelStream();
	void produceResponses(request, execute, stream, normalizeError);
	const result = stream.result();
	return { events: stream, result, metadata: result.then(createModelCallMetadataFromMessage, () => ({})) };
}

async function produceResponses<TApi extends Api, TOptions extends StreamOptions>(
	request: ModelCallRequest<TApi, TOptions>,
	execute: ResponsesAdapterExecutor<TApi, TOptions>,
	stream: LanguageModelStream,
	normalizeError: typeof normalizeProviderError,
): Promise<void> {
	const { model, options } = request;
	const output = createAssistantMessage(model);
	const signal = options?.signal;
	let started = false;
	const diagnostics = new ProviderStreamDiagnostics();
	try {
		if (signal?.aborted) throw new AIAbortedError();
		await execute({
			request,
			signal,
			beginRequest: (selected) => diagnostics.begin(selected),
			consume(events, streamOptions) {
				return processResponsesStream(events, output, stream, model, {
					...streamOptions,
					onFirstEvent: () => diagnostics.event(),
				});
			},
			start() {
				if (started) return;
				started = true;
				diagnostics.streamStarted();
				stream.push({ type: "start", partial: output });
			},
		});
		if (signal?.aborted) throw new AIAbortedError();
		if (!started) throw new AIStreamProtocolError("Provider stream started without publishing its lifecycle start");
		if (output.stopReason === "error" || output.stopReason === "aborted") {
			throw new Error("Provider returned a failed response status");
		}
		stream.push({ type: "done", reason: output.stopReason, message: output });
	} catch (error) {
		const failure = signal?.aborted
			? new AIAbortedError(undefined, { provider: model.provider, modelId: model.id, cause: error })
			: normalizeError(error, model);
		const normalizedError = diagnostics.failure(failure, output);
		failLanguageModelStream(
			stream,
			model,
			normalizedError,
			normalizedError.code === "AI_ABORTED" ? "aborted" : "error",
			{
				...output,
				stopReason: normalizedError.code === "AI_ABORTED" ? "aborted" : "error",
				errorMessage: normalizedError.message,
			},
		);
	}
}

function createAssistantMessage<TApi extends Api>(model: Model<TApi>): AssistantMessage {
	return createProtocolAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
}
