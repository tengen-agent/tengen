import Anthropic from "@anthropic-ai/sdk";
import type { FetchFunction, Model } from "../../types.js";
import { resolveProviderMaxRetries } from "../retry-policy.js";

const claudeCodeVersion = "2.1.2";

type AnthropicDefaultHeaders = Record<string, string | null>;

export function normalizeAnthropicBaseUrl(baseUrl: string | undefined): string | undefined {
	if (!baseUrl) return undefined;
	const trimmed = baseUrl.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		const trimmedPath = parsed.pathname.replace(/\/+$/, "");
		if (!trimmedPath.endsWith("/v1")) return trimmed;
		// @anthropic-ai/sdk 会在所有资源路径前固定拼接 `/v1/...`，仅剥离末尾独立的 `/v1`
		// 路径段，避免 `/v1/v1/messages`，同时不影响 `/v1beta` 或中间段 `/v1/anthropic`。
		const strippedPath = trimmedPath.slice(0, -"/v1".length);
		parsed.pathname = strippedPath || "/";
		const normalized = parsed.toString();
		return strippedPath === "" && !parsed.search && !parsed.hash ? normalized.replace(/\/$/, "") : normalized;
	} catch {
		return trimmed;
	}
}

export function createAnthropicClient(
	model: Model<"anthropic-messages">,
	apiKey: string,
	interleavedThinking: boolean,
	optionsHeaders?: Record<string, string>,
	dynamicHeaders?: Record<string, string>,
	providerFetch?: FetchFunction,
	maxRetries?: number,
): { client: Anthropic; isOAuthToken: boolean } {
	const resolvedMaxRetries = resolveProviderMaxRetries(maxRetries);
	const baseURL = normalizeAnthropicBaseUrl(model.gatewayUrl || model.baseUrl);
	const betaFeatures = interleavedThinking ? ["interleaved-thinking-2025-05-14"] : [];

	if (model.provider === "github-copilot") {
		return {
			client: new Anthropic({
				apiKey: null,
				authToken: apiKey,
				webhookKey: null,
				baseURL,
				dangerouslyAllowBrowser: true,
				defaultHeaders: buildAnthropicDefaultHeaders(
					{
						accept: "text/event-stream",
						"anthropic-dangerous-direct-browser-access": "true",
						...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
					},
					model.headers,
					dynamicHeaders,
					optionsHeaders,
				),
				fetch: providerFetch,
				maxRetries: resolvedMaxRetries,
			}),
			isOAuthToken: false,
		};
	}

	if (isOAuthToken(apiKey)) {
		const oauthBetas = ["claude-code-20250219", "oauth-2025-04-20", ...betaFeatures];
		return {
			client: new Anthropic({
				apiKey: null,
				authToken: apiKey,
				webhookKey: null,
				baseURL,
				dangerouslyAllowBrowser: true,
				defaultHeaders: buildAnthropicDefaultHeaders(
					{
						accept: "text/event-stream",
						"anthropic-dangerous-direct-browser-access": "true",
						"anthropic-beta": oauthBetas.join(","),
						"user-agent": `claude-cli/${claudeCodeVersion} (external, cli)`,
						"x-app": "cli",
					},
					model.headers,
					optionsHeaders,
				),
				fetch: providerFetch,
				maxRetries: resolvedMaxRetries,
			}),
			isOAuthToken: true,
		};
	}

	// 新版 @anthropic-ai/sdk@1.x（API 2026-10-21）统一采用 Authorization: Bearer 鉴权。
	// 始终显式传入 authToken 与 apiKey: null / webhookKey: null，阻断 SDK 隐式读取
	// ANTHROPIC_AUTH_TOKEN、ANTHROPIC_API_KEY 或本地默认 credential chain。
	return {
		client: new Anthropic({
			apiKey: null,
			authToken: apiKey,
			webhookKey: null,
			baseURL,
			dangerouslyAllowBrowser: true,
			defaultHeaders: buildAnthropicDefaultHeaders(
				{
					accept: "text/event-stream",
					"anthropic-dangerous-direct-browser-access": "true",
					...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
				},
				model.headers,
				optionsHeaders,
			),
			fetch: providerFetch,
			maxRetries: resolvedMaxRetries,
		}),
		isOAuthToken: false,
	};
}

function isOAuthToken(apiKey: string): boolean {
	return apiKey.includes("sk-ant-oat");
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, target: string): boolean {
	const lowered = target.toLowerCase();
	return Object.keys(headers).some((key) => key.toLowerCase() === lowered);
}

function buildAnthropicDefaultHeaders(
	baseHeaders: Record<string, string>,
	...customHeaderSources: (Record<string, string> | undefined)[]
): AnthropicDefaultHeaders {
	const customHeaders: Record<string, string> = {};
	for (const headers of customHeaderSources) {
		if (headers) Object.assign(customHeaders, headers);
	}
	const merged: AnthropicDefaultHeaders = { ...baseHeaders, ...customHeaders };
	// 用户显式指定大写或混合大小写 Accept 时移除默认小写 accept，避免重复键覆盖顺序不确定。
	if (hasHeaderCaseInsensitive(customHeaders, "accept") && !("accept" in customHeaders)) {
		delete merged.accept;
	}
	// 用户显式指定 x-api-key 且未提供 Authorization 时，移除 SDK 默认注入的 Bearer 头，避免双鉴权头冲突。
	if (
		hasHeaderCaseInsensitive(customHeaders, "x-api-key") &&
		!hasHeaderCaseInsensitive(customHeaders, "authorization")
	) {
		merged.authorization = null;
	}
	return merged;
}
