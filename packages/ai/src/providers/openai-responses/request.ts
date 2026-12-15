import OpenAI from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import type { Context, Model, Usage } from "../../types.js";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "../github-copilot-headers.js";
import { resolveProviderMaxRetries } from "../retry-policy.js";
import { convertResponsesMessages, convertResponsesTools } from "./messages.js";
import type { OpenAIResponsesOptions } from "./options.js";

const OPENAI_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);

type ResponsesReasoning = NonNullable<ResponseCreateParamsStreaming["reasoning"]>;

export function resolveOpenAIResponsesHeaders(
	model: Model<"openai-responses">,
	context: Context,
	options?: OpenAIResponsesOptions,
): Record<string, string> {
	const headers = { ...model.headers };
	if (model.provider === "github-copilot") {
		Object.assign(
			headers,
			buildCopilotDynamicHeaders({
				messages: context.messages,
				hasImages: model.input.includes("image") && hasCopilotVisionInput(context.messages),
			}),
		);
	}
	Object.assign(headers, options?.headers);
	return headers;
}

export function createOpenAIResponsesClient(
	model: Model<"openai-responses">,
	context: Context,
	apiKey: string,
	options?: OpenAIResponsesOptions,
): OpenAI {
	// 旧 WS 端点允许直接填完整路径；SDK 在 HTTP 和 WebSocket 下都会追加 /responses。
	const baseURL = (model.gatewayUrl || model.baseUrl).replace(/\/responses\/*(?=[?#]|$)/, "");
	const isOfficialOpenAI = URL.parse(baseURL)?.origin === "https://api.openai.com";
	return new OpenAI({
		apiKey,
		adminAPIKey: null,
		webhookSecret: null,
		// 自定义端点显式屏蔽宿主机 OPENAI_ORG_ID / OPENAI_PROJECT_ID，避免把官方组织头透传到第三方网关。
		...(isOfficialOpenAI ? {} : { organization: null, project: null }),
		baseURL,
		dangerouslyAllowBrowser: true,
		defaultHeaders: resolveOpenAIResponsesHeaders(model, context, options),
		fetch: options?.fetch,
		maxRetries: resolveProviderMaxRetries(options?.maxRetries),
	});
}

export function buildOpenAIResponsesParams(
	model: Model<"openai-responses">,
	context: Context,
	options?: OpenAIResponsesOptions,
): ResponseCreateParamsStreaming {
	const cacheRetention = resolveCacheRetention(options?.cacheRetention);
	const params: ResponseCreateParamsStreaming = {
		model: model.id,
		input: convertResponsesMessages(model, context, OPENAI_TOOL_CALL_PROVIDERS),
		stream: true,
		prompt_cache_key: cacheRetention === "none" ? undefined : (options?.promptCacheKey ?? options?.sessionId),
		prompt_cache_retention: getPromptCacheRetention(model.baseUrl, cacheRetention),
		store: false,
	};

	if (options?.maxTokens) params.max_output_tokens = options.maxTokens;
	if (options?.temperature !== undefined) params.temperature = options.temperature;
	if (options?.serviceTier !== undefined) params.service_tier = options.serviceTier;
	if (context.tools) params.tools = convertResponsesTools(context.tools);

	if (model.reasoning) {
		const isOff = !options?.reasoningEffort || options.reasoningEffort === "off";
		if (isOff) {
			// Only emit effort:"none" when the model declares "none" or is on official OpenAI without custom levels;
			// custom/third-party endpoints whose levels start at "low" reject "none".
			const supportsNone = model.reasoningLevels?.length
				? model.reasoningLevels.includes("none")
				: model.baseUrl.includes("api.openai.com");
			if (supportsNone) {
				params.reasoning = {
					effort: "none",
					summary: options?.reasoningSummary || "auto",
				};
			}
		} else {
			params.reasoning = {
				effort: options.reasoningEffort as ResponsesReasoning["effort"],
				summary: options?.reasoningSummary || "auto",
			};
			if (options.reasoningEffort !== "none") params.include = ["reasoning.encrypted_content"];
		}
	}

	return params;
}

export function applyServiceTierPricing(
	usage: Usage,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
): void {
	const multiplier = getServiceTierCostMultiplier(serviceTier);
	if (multiplier === 1) return;
	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= multiplier;
	usage.cost.cacheWrite *= multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

function resolveCacheRetention(cacheRetention: OpenAIResponsesOptions["cacheRetention"]): "none" | "short" | "long" {
	if (cacheRetention) return cacheRetention;
	if (typeof process !== "undefined" && process.env.PI_CACHE_RETENTION === "long") return "long";
	return "short";
}

function getPromptCacheRetention(baseUrl: string, cacheRetention: "none" | "short" | "long"): "24h" | undefined {
	return cacheRetention === "long" && baseUrl.includes("api.openai.com") ? "24h" : undefined;
}

function getServiceTierCostMultiplier(serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined): number {
	switch (serviceTier) {
		case "flex":
			return 0.5;
		case "priority":
			return 2;
		default:
			return 1;
	}
}
