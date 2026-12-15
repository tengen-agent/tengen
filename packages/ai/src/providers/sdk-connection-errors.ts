import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { AIAbortedError, AIError, isAIError } from "../protocol/index.js";
import { normalizeProviderError } from "../provider-kit/index.js";
import type { Api, Model } from "../types.js";

function connectionFailure(model: Model<Api>, error: Error, code: "AI_TIMEOUT" | "AI_TRANSPORT_FAILED"): AIError {
	return new AIError(code, error.message, {
		provider: model.provider,
		modelId: model.id,
		api: model.api,
		faultLocation: "network",
		retryable: true,
		cause: error,
	});
}

/** SDK errors inherit Error.name; identify them before crossing the provider boundary. */
export function normalizeOpenAISdkError<TApi extends Api>(error: unknown, model: Model<TApi>): AIError {
	if (isAIError(error)) return error;
	const options = { provider: model.provider, modelId: model.id, cause: error };
	if (error instanceof OpenAI.APIUserAbortError) return new AIAbortedError(error.message, options);
	if (error instanceof OpenAI.APIConnectionTimeoutError) return connectionFailure(model, error, "AI_TIMEOUT");
	if (error instanceof OpenAI.APIConnectionError) return connectionFailure(model, error, "AI_TRANSPORT_FAILED");
	return normalizeProviderError(error, model);
}

export function normalizeAnthropicSdkError<TApi extends Api>(error: unknown, model: Model<TApi>): AIError {
	if (isAIError(error)) return error;
	const options = { provider: model.provider, modelId: model.id, cause: error };
	if (error instanceof Anthropic.APIUserAbortError) return new AIAbortedError(error.message, options);
	if (error instanceof Anthropic.APIConnectionTimeoutError) return connectionFailure(model, error, "AI_TIMEOUT");
	if (error instanceof Anthropic.APIConnectionError) return connectionFailure(model, error, "AI_TRANSPORT_FAILED");
	return normalizeProviderError(error, model);
}
