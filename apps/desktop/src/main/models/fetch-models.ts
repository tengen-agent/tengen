import { isApiVersionPathSegment, resolveEndpointBaseUrl } from "@tengen/ai/protocol";
import { resolveNodeConfigurationHeaders, resolveNodeConfigurationValue } from "@tengen/runtime-node/host";
import type { FetchedProviderModel } from "../../preload/api-types/models.js";
import { desktopModelFetch } from "../proxy/proxy-host.js";
import { enrichFetchedModels } from "./enrich-fetched-models.js";
import { getDesktopModelSettingsService } from "./model-settings-host.js";
import { parseProviderModels } from "./parse-provider-models.js";
import { getCachedModelsDevCatalog } from "./presets/models-dev.js";

const ANTHROPIC_API_VERSION = "2026-10-21";
const GEMINI_NATIVE_API = "google-generative-ai";
const UNRECOGNIZED_MODEL_LIST = "接口未返回可识别的模型列表";

function hasHeader(headers: Record<string, string>, name: string): boolean {
	const target = name.toLowerCase();
	return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

function withPathname(base: URL, pathname: string): string {
	const next = new URL(base.toString());
	next.pathname = pathname;
	return next.toString();
}

/**
 * 构造拉取模型列表的候选 URL。
 *
 * `anthropic-messages` 的 baseUrl 按 Anthropic SDK 约定通常不带 `/v1`，但上游模型接口一般挂在
 * `/v1/models` 下；若用户已显式带 `/v1` 则直接拼 `/models` 避免 `/v1/v1/models`。未带 `/v1`
 * 时优先试 `/v1/models`，遇 404 再回退 `/models` 以兼容非标准路径的中转站。
 *
 * 其余协议与对话请求共用 `resolveEndpointBaseUrl`，先请求对话实际使用的根下的 `/models`。
 *
 * Gemini 原生端点常由聚合网关提供，这类网关只在 OpenAI 兼容的 `/v1/models` 下列模型；原生地址
 * 404 或返回非模型列表时，再试去掉末尾版本段后的 `/v1/models`。该回退只用于拉取列表，
 * 不改变对话请求的地址。
 */
function buildModelsCandidateUrls(baseUrl: string, api: string | undefined, autoVersionPath?: boolean): string[] {
	if (api !== "anthropic-messages") {
		const root = new URL(resolveEndpointBaseUrl(api, baseUrl, autoVersionPath));
		const primary = withPathname(root, `${root.pathname.replace(/\/+$/, "")}/models`);
		if (api !== GEMINI_NATIVE_API) return [primary];
		const raw = new URL(baseUrl.trim());
		const segments = raw.pathname.replace(/\/+$/, "").split("/");
		if (isApiVersionPathSegment(segments.at(-1) ?? "")) segments.pop();
		const fallback = withPathname(raw, `${segments.join("/")}/v1/models`);
		return fallback === primary ? [primary] : [primary, fallback];
	}
	const parsed = new URL(baseUrl);
	const trimmedPath = parsed.pathname.replace(/\/+$/, "");
	const directUrl = withPathname(parsed, `${trimmedPath}/models`);
	if (trimmedPath.endsWith("/v1")) return [directUrl];
	return [withPathname(parsed, `${trimmedPath}/v1/models`), directUrl];
}

/** 错误里带上实际请求的地址，用户据此判断是否需要切换“自适应版本段”；省略查询串以免带出凭据。 */
function withRequestUrl(message: string, url: string): string {
	const parsed = new URL(url);
	return `${message}（GET ${parsed.origin}${parsed.pathname}）`;
}

/** 响应体不是 JSON 或没有可识别的模型时返回空列表，由调用方决定换候选地址还是报错。 */
async function readModelList(res: Response, api: string | undefined): Promise<FetchedProviderModel[]> {
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return [];
	}
	const models = parseProviderModels(body);
	// Gemini 原生接口的模型名形如 `models/gemini-2.5-pro`，请求时只用后半段。
	if (api !== GEMINI_NATIVE_API) return models;
	return models.map((model) => ({ ...model, id: model.id.replace(/^models\//, "") }));
}

function buildModelsHeaderAttempts(
	baseHeaders: Record<string, string>,
	apiKey: string | undefined,
	api: string | undefined,
): Record<string, string>[] {
	const headers = { ...baseHeaders };
	const isAnthropic = api === "anthropic-messages";
	if (isAnthropic && !hasHeader(headers, "anthropic-version")) {
		headers["anthropic-version"] = ANTHROPIC_API_VERSION;
	}
	if (!apiKey) return [headers];

	if (hasHeader(headers, "authorization") || hasHeader(headers, "x-api-key") || hasHeader(headers, "x-goog-api-key")) {
		return [headers];
	}

	// Gemini 官方接口只认 x-goog-api-key；中转网关多数仍用 Bearer，鉴权失败时再退回。
	if (api === GEMINI_NATIVE_API) {
		return [
			{ ...headers, "x-goog-api-key": apiKey },
			{ ...headers, Authorization: `Bearer ${apiKey}` },
		];
	}

	// 新版 Anthropic Messages（2026-10-21）与 OpenAI 协议统一使用 Authorization: Bearer 鉴权。
	return [{ ...headers, Authorization: `Bearer ${apiKey}` }];
}

/**
 * 拉取本地自定义 provider 的模型列表接口（OpenAI 兼容 `/models` 与 Anthropic `/v1/models`），
 * 返回上游模型列表及其参数，供设置页「从接口拉取」挑选并批量填写模型配置。
 *
 * 仅面向本地 models.json 里的 provider（Ollama / vLLM / LM Studio / 任意
 * openai-compatible 或 anthropic-messages 网关）。apiKey / headers 沿用 coding-agent 的解析规则
 * （`!command` 执行、环境变量名、字面量）。
 *
 * 候选路径与鉴权回退共用同一个服务商的模型网络策略。
 */
export async function fetchProviderModels(
	providerName: string,
): Promise<{ models: FetchedProviderModel[]; error?: string }> {
	const config = await getDesktopModelSettingsService().getConfig();
	const provider = config.providers[providerName];
	if (!provider) return { models: [], error: `provider "${providerName}" 不在本地 models.json` };
	if (!provider.baseUrl) return { models: [], error: `provider "${providerName}" 缺 baseUrl` };

	let candidateUrls: string[];
	try {
		candidateUrls = buildModelsCandidateUrls(provider.baseUrl, provider.api, provider.autoVersionPath);
	} catch {
		return { models: [], error: `baseUrl 解析失败：${provider.baseUrl}` };
	}

	const baseHeaders: Record<string, string> = { ...resolveNodeConfigurationHeaders(provider.headers) };
	const resolvedApiKey = provider.apiKey ? resolveNodeConfigurationValue(provider.apiKey) : undefined;
	const headerAttempts = buildModelsHeaderAttempts(baseHeaders, resolvedApiKey, provider.api);

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15_000);
	try {
		const fetchModels = desktopModelFetch(providerName);
		let lastError = "";
		for (const [urlIndex, url] of candidateUrls.entries()) {
			let tryNextUrl = false;
			for (const [authIndex, headers] of headerAttempts.entries()) {
				const res = await fetchModels(url, { method: "GET", headers, signal: controller.signal });
				const hasNextUrl = urlIndex + 1 < candidateUrls.length;
				if (res.ok) {
					const parsed = await readModelList(res, provider.api);
					if (parsed.length > 0) {
						// 网关没报的上下文/思考档位等参数用 models.dev 目录补上。
						return { models: enrichFetchedModels(await getCachedModelsDevCatalog(), parsed) };
					}
					// 部分网关对未知路径返回 200 加前端页面，与 404 同等对待。
					lastError = withRequestUrl(UNRECOGNIZED_MODEL_LIST, url);
					if (hasNextUrl) {
						tryNextUrl = true;
						break;
					}
					return { models: [], error: lastError };
				}
				await res.body?.cancel();
				lastError = withRequestUrl(`接口返回 ${res.status} ${res.statusText}`, url);
				if (res.status === 404 && hasNextUrl) {
					tryNextUrl = true;
					break;
				}
				const authRejected =
					res.status === 401 || res.status === 403 || (res.status === 400 && provider.api === GEMINI_NATIVE_API);
				if (authRejected && authIndex + 1 < headerAttempts.length) {
					continue;
				}
				return { models: [], error: lastError };
			}
			if (!tryNextUrl) break;
		}
		return { models: [], error: lastError || UNRECOGNIZED_MODEL_LIST };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { models: [], error: `拉取失败：${msg}` };
	} finally {
		clearTimeout(timer);
	}
}
