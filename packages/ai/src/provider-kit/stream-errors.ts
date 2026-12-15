import {
	AIError,
	type AIErrorOptions,
	type AIRequestDiagnostics,
	AIStreamProtocolError,
	type AssistantMessage,
} from "../protocol/index.js";

export class EmptyProviderStreamError extends AIStreamProtocolError {
	constructor(cause?: unknown, options: AIErrorOptions = {}) {
		super("Stream ended without provider events", {
			...options,
			cause,
			retryable: options.retryable ?? true,
			metadata: { reason: "empty_provider_stream" },
		});
		this.name = "EmptyProviderStreamError";
	}
}

/** 每次调用独立计时；仅记录适配器观察到的事实，不将流开始等同于收到首个有效事件。 */
export class ProviderStreamDiagnostics {
	private startTime?: number;
	private firstEventMs?: number;
	private transport?: AIRequestDiagnostics["transport"];
	private streaming = false;

	begin(transport?: AIRequestDiagnostics["transport"]): void {
		this.transport = transport;
		this.startTime = performance.now();
		this.firstEventMs = undefined;
		this.streaming = false;
	}

	streamStarted(): void {
		this.streaming = true;
	}

	event(): void {
		this.streaming = true;
		if (this.startTime !== undefined) this.firstEventMs ??= Math.round(performance.now() - this.startTime);
	}

	failure(error: AIError, output: AssistantMessage): AIError {
		if (this.startTime === undefined || error.code === "AI_ABORTED") return error;
		const options: AIErrorOptions = {
			...error,
			cause: error,
			api: output.api,
			transport: this.transport,
			durationMs: Math.round(performance.now() - this.startTime),
			firstEventMs: this.firstEventMs,
			phase:
				error.code === "AI_RESPONSE_VALIDATION_FAILED"
					? "decode"
					: this.streaming || error instanceof AIStreamProtocolError
						? "stream"
						: (error.phase ?? "request"),
			// 已有部分输出或工具调用时，不能因瞬时错误而重放整轮。
			retryable: output.content.length === 0 && error.retryable,
		};
		if (error instanceof EmptyProviderStreamError) return new EmptyProviderStreamError(error, options);
		if (error instanceof AIStreamProtocolError) return new AIStreamProtocolError(error.message, options);
		return new AIError(error.code, error.message, options);
	}
}

export function isSdkEmptyStreamError(error: unknown): boolean {
	return error instanceof Error && /without sending any chunks/i.test(error.message);
}
