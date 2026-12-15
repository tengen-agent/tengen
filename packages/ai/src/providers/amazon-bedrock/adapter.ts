import {
	type BedrockRuntimeClient,
	ConverseStreamCommand,
	type ConverseStreamCommandInput,
	type ConverseStreamCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";
import {
	AIAbortedError,
	type AssistantMessage,
	createAssistantMessage as createProtocolAssistantMessage,
} from "../../protocol/index.js";
import { EmptyProviderStreamError, normalizeProviderError, validateWirePayload } from "../../provider-kit/index.js";
import { ProviderStreamDiagnostics } from "../../provider-kit/stream-errors.js";
import {
	failLanguageModelStream,
	type LanguageModelAdapter,
	LanguageModelStream,
	type ModelCallRequest,
	type ModelStreamResponse,
} from "../../runtime/language-model-adapter.js";
import { createModelCallMetadataFromMessage } from "../../runtime/model-call-result.js";
import type { Model } from "../../types.js";
import { createBedrockClient } from "./client.js";
import { BedrockEventReducer } from "./events.js";
import type { BedrockOptions } from "./options.js";
import { buildBedrockCommandInput } from "./request.js";
import { bedrockConverseStreamEventSchema } from "./response-schema.js";

export type BedrockCommandSender = (
	input: ConverseStreamCommandInput,
	options: BedrockOptions,
) => Promise<Pick<ConverseStreamCommandOutput, "stream">>;

export interface BedrockAdapterDependencies {
	readonly send?: BedrockCommandSender;
}

export const bedrockAdapter = createBedrockAdapter();

export function createBedrockAdapter(
	dependencies: BedrockAdapterDependencies = {},
): LanguageModelAdapter<"bedrock-converse-stream", BedrockOptions> {
	return {
		api: "bedrock-converse-stream",
		capabilities: {
			streaming: true,
			tools: true,
			structuredOutput: false,
			reasoning: true,
			parallelToolCalls: true,
		},
		async stream(request) {
			return createBedrockModelStream(request, dependencies.send);
		},
	};
}

function createBedrockModelStream(
	request: ModelCallRequest<"bedrock-converse-stream", BedrockOptions>,
	send: BedrockCommandSender | undefined,
): ModelStreamResponse {
	const stream = new LanguageModelStream();
	void produceBedrockStream(request, send, stream);
	const result = stream.result();
	return { events: stream, result, metadata: result.then(createModelCallMetadataFromMessage, () => ({})) };
}

async function produceBedrockStream(
	request: ModelCallRequest<"bedrock-converse-stream", BedrockOptions>,
	send: BedrockCommandSender | undefined,
	stream: LanguageModelStream,
): Promise<void> {
	const { model, context, options = {} } = request;
	const output = createAssistantMessage(model);
	const diagnostics = new ProviderStreamDiagnostics();
	let client: BedrockRuntimeClient | undefined;
	try {
		if (options.signal?.aborted) throw new AIAbortedError();
		const commandInput = buildBedrockCommandInput(model, context, options);
		options.onPayload?.(commandInput);
		let response: Pick<ConverseStreamCommandOutput, "stream">;
		if (send) {
			diagnostics.begin();
			response = await send(commandInput, options);
		} else {
			client = await createBedrockClient(options);
			diagnostics.begin();
			response = await client.send(new ConverseStreamCommand(commandInput), { abortSignal: options.signal });
		}
		diagnostics.streamStarted();
		if (!response.stream) throw new EmptyProviderStreamError();
		const reducer = new BedrockEventReducer(output, stream, model);
		let receivedProviderEvent = false;
		for await (const item of response.stream) {
			receivedProviderEvent = true;
			validateWirePayload(bedrockConverseStreamEventSchema, item, {
				provider: model.provider,
				payloadType: "Amazon Bedrock Converse stream event",
			});
			diagnostics.event();
			reducer.consume(item);
		}
		if (!receivedProviderEvent) throw new EmptyProviderStreamError();
		reducer.finish();
		if (options.signal?.aborted) throw new AIAbortedError();
		if (output.stopReason === "error" || output.stopReason === "aborted") {
			throw new Error("Amazon Bedrock returned a failed response status");
		}
		stream.push({ type: "done", reason: output.stopReason, message: output });
	} catch (error) {
		const normalizedError = options.signal?.aborted
			? new AIAbortedError(undefined, { provider: model.provider, modelId: model.id, cause: error })
			: diagnostics.failure(normalizeProviderError(error, model), output);
		failLanguageModelStream(stream, model, normalizedError, options.signal?.aborted ? "aborted" : "error", {
			...output,
			stopReason: options.signal?.aborted ? "aborted" : "error",
			errorMessage: normalizedError.message,
		});
	} finally {
		// send 在拿到响应头时就返回，必须等事件流迭代结束后才能关闭连接。
		client?.destroy();
	}
}

function createAssistantMessage(model: Model<"bedrock-converse-stream">): AssistantMessage {
	return createProtocolAssistantMessage({ api: model.api, provider: model.provider, model: model.id });
}
