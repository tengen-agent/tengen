export type KnownApi =
	| "openai-completions"
	| "openai-responses"
	| "azure-openai-responses"
	| "nvidia-openai-responses"
	| "qwen-openai-completions"
	| "openai-completions-deepseek"
	| "zai-openai-completions"
	| "zhipu-openai-completions"
	| "anthropic-messages"
	| "bedrock-converse-stream"
	| "google-generative-ai"
	| "google-gemini-cli"
	| "google-vertex";

export type Api = KnownApi | (string & {});

/** 缺省时由协议适配器决定，不是强制 SSE。 */
export type ModelTransportPreference = "prefer-websocket" | "sse";

export type AnthropicThinkingProtocol = "auto" | "standard" | "adaptive";

export function isAnthropicThinkingProtocol(value: unknown): value is AnthropicThinkingProtocol {
	return value === "auto" || value === "standard" || value === "adaptive";
}

export function isAnthropicMessagesApi(api: string | undefined): boolean {
	return api === "anthropic-messages" || api === "anthropic";
}

export function supportsFineGrainedToolStreaming(api: string | undefined): boolean {
	return isAnthropicMessagesApi(api);
}

export function supportsModelTransportPreference(api: string | undefined): boolean {
	return api === "openai-responses";
}

/**
 * Bedrock 使用专用的 HTTP handler，而非任意调用方的 fetch。
 */
export const APIS_WITHOUT_FETCH_INJECTION: readonly Api[] = ["bedrock-converse-stream"];

export function supportsProviderFetchInjection(api: Api): boolean {
	return !APIS_WITHOUT_FETCH_INJECTION.includes(api);
}

export type KnownProvider =
	| "amazon-bedrock"
	| "anthropic"
	| "google"
	| "google-gemini-cli"
	| "google-antigravity"
	| "google-vertex"
	| "openai"
	| "azure-openai-responses"
	| "github-copilot"
	| "xai"
	| "groq"
	| "cerebras"
	| "openrouter"
	| "vercel-ai-gateway"
	| "zai"
	| "zhipu"
	| "mistral"
	| "minimax"
	| "minimax-cn"
	| "huggingface"
	| "opencode"
	| "kimi-coding"
	| "qwen"
	| "deepseek";

export type Provider = KnownProvider | string;
