import type { ChatErrorDetails } from "@shared/conversation";
import { AI_ERROR_CODES, type KnownApi } from "@tengen/ai/protocol";
import type { TFunction } from "i18next";

// 不能用“长得像标识符”认定可公开：令牌、客户名也可能仅包含字母和数字。
const COPYABLE_CODES = new Set<string>(Object.values(AI_ERROR_CODES));
const COPYABLE_PROVIDER_CODES = new Set([
	"upstream_error",
	"upstream_protocol_error",
	"upstream_timeout",
	"upstream_connection_error",
	"upstream_stream_error",
	"server_error",
	"internal_error",
	"overloaded_error",
	"rate_limit_error",
	"service_unavailable",
	"timeout",
	"insufficient_quota",
]);
const COPYABLE_APIS = new Set<string>([
	"openai-responses",
	"openai-completions",
	"azure-openai-responses",
	"nvidia-openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-gemini-cli",
	"google-vertex",
	"bedrock-converse-stream",
	"qwen-openai-completions",
	"openai-completions-deepseek",
	"zai-openai-completions",
	"zhipu-openai-completions",
] satisfies KnownApi[]);

/** 剪贴板只接收明确放行的字段。供应商、模型、请求 ID 和未知编码只用于本地查看。 */
export function errorDiagnostics(t: TFunction<"chat">, details: ChatErrorDetails = {}) {
	const local: string[] = [];
	const safe: string[] = [];
	function add(line: string, canCopy = false) {
		local.push(line);
		if (canCopy) safe.push(line);
	}
	const d = details;
	const key = "messageList.errorBlock.diagnostic";
	if (d.code) add(t(`${key}.code`, { value: d.code }), COPYABLE_CODES.has(d.code));
	if (d.origin)
		add(t(`${key}.origin`, { value: d.origin }), ["provider", "tool", "runtime", "extension"].includes(d.origin));
	if (d.faultLocation && ["network", "gateway", "server", "upstream"].includes(d.faultLocation))
		add(t(`${key}.location.${d.faultLocation}`), true);
	if (d.statusCode !== undefined && Number.isInteger(d.statusCode) && d.statusCode >= 100 && d.statusCode < 600)
		add(t(`${key}.statusCode`, { value: d.statusCode }), true);
	if (d.provider) add(t(`${key}.provider`, { value: d.provider }));
	if (d.modelId) add(t(`${key}.model`, { value: d.modelId }));
	if (d.providerCode)
		add(t(`${key}.providerCode`, { value: d.providerCode }), COPYABLE_PROVIDER_CODES.has(d.providerCode));
	if (d.api) add(t(`${key}.api`, { value: d.api }), COPYABLE_APIS.has(d.api));
	if (d.transport) add(t(`${key}.transport`, { value: d.transport === "sse" ? "SSE" : "WebSocket" }), true);
	if (d.phase)
		add(
			t(`${key}.phase`, { value: d.phase }),
			["resolve", "request", "response", "stream", "decode"].includes(d.phase),
		);
	if (d.durationMs !== undefined) add(t(`${key}.duration`, { value: d.durationMs }), Number.isFinite(d.durationMs));
	if (d.firstEventMs !== undefined)
		add(t(`${key}.firstEvent`, { value: d.firstEventMs }), Number.isFinite(d.firstEventMs));
	if (d.requestId) add(t(`${key}.requestId`, { value: d.requestId }));
	if (d.retryable !== undefined) add(t(d.retryable ? `${key}.retryable` : `${key}.notRetryable`), true);
	if (d.retryAfterMs !== undefined)
		add(t(`${key}.retryAfter`, { value: d.retryAfterMs }), Number.isFinite(d.retryAfterMs));
	if (d.retryAttempts !== undefined)
		add(t(`${key}.attempts`, { value: d.retryAttempts }), Number.isSafeInteger(d.retryAttempts));
	if (
		d.retryStopReason &&
		["disabled", "not-retryable", "attempts-exhausted", "retry-after-exceeds-max-delay", "invalid-settings"].includes(
			d.retryStopReason,
		)
	)
		add(t(`${key}.stopReason.${d.retryStopReason}`), true);
	return { diagnostics: local.join("\n"), copyDiagnostics: safe.join("\n") };
}
