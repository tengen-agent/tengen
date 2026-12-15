import { resolveNodeConfigurationHeaders, resolveNodeConfigurationValue } from "@tengen/runtime-node/host";
import type { FetchedProviderModel } from "../../preload/api-types/models.js";
import { desktopModelFetch } from "../proxy/proxy-host.js";
import { enrichFetchedModels } from "./enrich-fetched-models.js";
import { getDesktopModelSettingsService } from "./model-settings-host.js";
import { parseProviderModels } from "./parse-provider-models.js";
import { getCachedModelsDevCatalog } from "./presets/models-dev.js";

const ANTHROPIC_API_VERSION = "2026-10-21";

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
 */
function buildModelsCandidateUrls(baseUrl: string, api?: string): string[] {
	const parsed = new URL(baseUrl);
	const trimmedPath = parsed.pathname.replace(/\/+$/, "");
	const directUrl = withPathname(parsed, `${trimmedPath}/models`);
	if (api !== "anthropic-messages" || trimmedPath.endsWith("/v1")) {
		return [directUrl];
	}
	return [withPathname(parsed, `${trimmedPath}/v1/models`), directUrl];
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

	if (hasHeader(headers, "authorization") || hasHeader(headers, "x-api-key")) {
		return [headers];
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
		candidateUrls = buildModelsCandidateUrls(provider.baseUrl, provider.api);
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
				if (res.ok) {
					const parsed = parseProviderModels(await res.json());
					if (parsed.length === 0) return { models: [], error: "接口未返回可识别的模型列表" };
					// 网关没报的上下文/思考档位等参数用 models.dev 目录补上。
					return { models: enrichFetchedModels(await getCachedModelsDevCatalog(), parsed) };
				}
				await res.body?.cancel();
				lastError = `接口返回 ${res.status} ${res.statusText}`;
				if (res.status === 404 && urlIndex + 1 < candidateUrls.length) {
					tryNextUrl = true;
					break;
				}
				if ((res.status === 401 || res.status === 403) && authIndex + 1 < headerAttempts.length) {
					continue;
				}
				return { models: [], error: lastError };
			}
			if (!tryNextUrl) break;
		}
		return { models: [], error: lastError || "接口未返回可识别的模型列表" };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { models: [], error: `拉取失败：${msg}` };
	} finally {
		clearTimeout(timer);
	}
}
