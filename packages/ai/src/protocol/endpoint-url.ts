/**
 * 端点 Base URL 的版本段自适应规则。
 *
 * OpenAI 系 SDK 把 baseUrl 当作含版本的根（直接拼 `/chat/completions`、`/responses`、`/models`），
 * Gemini 原生客户端以 `apiVersion = ""` 直接拼 `/models/...`。用户填写时常漏掉 `/v1` 或 `/v1beta`，
 * 开启自适应后在缺版本段时补上协议默认版本；已带任意版本段（如 `/api/paas/v4`、`/v1beta/openai`）
 * 时原样使用。关闭时完全按用户填写的地址请求，兼容在根路径直接提供接口的服务。
 *
 * Anthropic SDK 固定拼接 `/v1/...`，由其客户端自行规范化，不在此规则内。
 */

const OPENAI_STYLE_APIS: ReadonlySet<string> = new Set([
	"openai",
	"openai-completions",
	"openai-responses",
	"nvidia-openai-responses",
	"qwen-openai-completions",
	"openai-completions-deepseek",
	"zai-openai-completions",
	"zhipu-openai-completions",
]);

const GEMINI_NATIVE_API = "google-generative-ai";

/** 形如 `v1`、`v4`、`v1beta`、`v1alpha2` 的路径段视为已带 API 版本。 */
const VERSION_SEGMENT = /^v\d+(?:(?:alpha|beta)\d*)?$/i;

export function isApiVersionPathSegment(segment: string): boolean {
	return VERSION_SEGMENT.test(segment);
}

/** 协议缺版本段时补上的默认版本段；不参与自适应的协议返回 undefined。 */
export function defaultEndpointVersionSegment(api: string | undefined): "v1" | "v1beta" | undefined {
	if (api === undefined) return undefined;
	if (OPENAI_STYLE_APIS.has(api)) return "v1";
	if (api === GEMINI_NATIVE_API) return "v1beta";
	return undefined;
}

export function supportsAutoVersionPath(api: string | undefined): boolean {
	return defaultEndpointVersionSegment(api) !== undefined;
}

/**
 * 计算端点实际使用的 Base URL。`autoVersionPath` 缺省视为开启。
 * 无法解析的地址原样返回，由后续请求报告真实错误。
 */
export function resolveEndpointBaseUrl(api: string | undefined, baseUrl: string, autoVersionPath = true): string {
	const segment = defaultEndpointVersionSegment(api);
	if (!autoVersionPath || !segment) return baseUrl;
	let parsed: URL;
	try {
		parsed = new URL(baseUrl.trim());
	} catch {
		return baseUrl;
	}
	const path = parsed.pathname.replace(/\/+$/, "");
	if (path.split("/").some(isApiVersionPathSegment)) return baseUrl;
	parsed.pathname = `${path}/${segment}`;
	return parsed.toString();
}
