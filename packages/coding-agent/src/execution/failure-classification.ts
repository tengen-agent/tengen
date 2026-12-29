import { isProviderBillingFailure } from "@tengen/ai";

export type RuntimeFailureKind = "aborted" | "input-too-large" | "transient" | "permanent";

export function classifyRuntimeFailure(error: unknown, signal?: AbortSignal): RuntimeFailureKind {
	if (signal?.aborted) return "aborted";
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	if (/AbortError|\baborted\b|\bcancelled\b/i.test(message)) return "aborted";
	if (
		/context.?length|prompt is too long|input.?too.?long|maximum context|too many tokens|request entity too large|payload too large|\b413\b/i.test(
			message,
		)
	) {
		return "input-too-large";
	}
	return isRetryableRuntimeError(message) ? "transient" : "permanent";
}

export function isRetryableRuntimeError(message: string): boolean {
	if (isProviderBillingFailure(message)) return false;
	if (/WebSocket (?:closed|stream ended)|before terminal response|upstream_protocol_error/i.test(message)) return true;
	return /overloaded|rate.?limit|too many requests|no capacity available|model.?capacity.?exhausted|429|500|502|503|504|service.?unavailable|server error|internal error|connection.?error|connection.?refused|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|other side closed|fetch failed|upstream.?connect|reset before headers|terminated|retry delay/i.test(
		message,
	);
}
