/**
 * 把 provider / 网关吐出来的原始错误串归成有限几类，供消息流里的错误卡选择
 * 图标、人话文案与恢复动作。
 *
 * 只决定界面提示。重试资格由运行时判断，不能从展示分类反推。
 */
import type { ChatErrorDetails, ChatErrorKind } from "@shared/conversation";

export type { ChatErrorKind } from "@shared/conversation";

export type ChatErrorClassificationDetails = Pick<
	ChatErrorDetails,
	"origin" | "statusCode" | "code" | "providerCode" | "faultLocation"
>;

/**
 * 配额 / 余额耗尽。重置时间通常在数小时后，重试无意义，只能等或充值。
 * 关键词与 retry-controller 的「非重试」名单对齐。
 */
const QUOTA =
	/额度已用尽|额度不足|窗口额度|余额不足|Token Plan|insufficient.?quota|insufficient.?balance|quota.?exhausted|quota.?exceeded|out of quota|exceeded your current quota|billing|payment required|\b402\b/i;

/** 鉴权失败：密钥无效 / 过期 / 无权限。 */
const AUTH =
	/\b401\b|\b403\b|unauthorized|forbidden|invalid.?api.?key|invalid.?x-api-key|authentication.?(error|failed)|permission.?denied|no api key found|api key not|未登录|登录已过期|密钥无效/i;

/** 限流：请求太密，等一会儿就好。 */
const RATE_LIMIT = /\b429\b|rate.?limit|too many requests|overloaded|请求过于频繁/i;

/** 服务端故障：网关或上游 5xx。 */
const SERVER =
	/\b5\d{2}\b|service.?unavailable|server error|internal error|bad gateway|upstream.?connect|gateway.?timeout|no capacity available|model.?capacity.?exhausted/i;

/** 本地网络够不着服务：连不上、断流、超时。 */
const NETWORK =
	/fetch failed|connection.?(error|refused|reset|closed)|other side closed|reset before headers|socket hang up|network.?error|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|terminated|timed? ?out|超时/i;

/**
 * 归类一条错误文本（及可选的结构化错误详情）。
 *
 * 明确来自本地非 provider（runtime / tool / extension）且未携带 HTTP statusCode
 * 的错误直接归为 unknown，避免把版本号、行号等普通数字误判成 HTTP 状态码。
 *
 * 配额耗尽有时也报 429，保留这条优先规则。其余先看结构化信息，
 * 老会话缺字段时才按原文兜底。网关异常本身不能证明端点协议配置错误。
 */
export function classifyChatError(text: string, details?: ChatErrorClassificationDetails): ChatErrorKind {
	const { statusCode, origin, code, providerCode, faultLocation } = details ?? {};
	if (origin && origin !== "provider" && statusCode === undefined) return "unknown";
	if (
		code === "AI_BILLING_REQUIRED" ||
		statusCode === 402 ||
		providerCode === "insufficient_quota" ||
		QUOTA.test(text)
	)
		return "quota";
	if (
		code === "AI_AUTHENTICATION_FAILED" ||
		code === "AI_PERMISSION_DENIED" ||
		statusCode === 401 ||
		statusCode === 403
	)
		return "auth";
	if (code === "AI_RATE_LIMITED" || statusCode === 429) return "rate_limit";
	if (statusCode === 504) return "gateway_timeout";
	if (statusCode === 502) return "gateway";
	if (statusCode !== undefined && statusCode >= 500 && statusCode < 600) return "server";
	if (faultLocation === "upstream" || providerCode?.startsWith("upstream_")) return "upstream";
	if (code === "AI_TIMEOUT" || statusCode === 408 || providerCode === "timeout") return "timeout";
	if (providerCode === "rate_limit_error" || providerCode === "rate_limit_exceeded") return "rate_limit";
	if (code === "AI_STREAM_PROTOCOL_FAILED" || code === "AI_RESPONSE_VALIDATION_FAILED") return "protocol";
	if (faultLocation) return faultLocation;
	if (AUTH.test(text)) return "auth";
	if (RATE_LIMIT.test(text)) return "rate_limit";
	if (SERVER.test(text)) return "server";
	if (NETWORK.test(text)) return "network";
	return "unknown";
}
