import { describe, expect, it } from "vitest";
import {
	AIError,
	getAIErrorDetails,
	isProviderBillingFailure,
	isRetryableProviderFailure,
} from "../src/protocol/index.js";
import { normalizeProviderError, requireProviderCredential } from "../src/provider-kit/index.js";
import { normalizeAssistantMessageError } from "../src/runtime/index.js";
import type { Model } from "../src/types.js";

const model: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "https://provider.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000,
	maxTokens: 100,
};

describe("normalizeProviderError", () => {
	it("restores a structured terminal assistant failure without text classification", () => {
		const details = getAIErrorDetails(
			new AIError("AI_BILLING_REQUIRED", "quota exhausted", {
				retryable: false,
				statusCode: 402,
				provider: "test-provider",
				modelId: "test-model",
				providerCode: "insufficient_quota",
			}),
		);
		const restored = normalizeAssistantMessageError(
			{
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: "503 temporary text that must not override the contract",
				failure: details,
				timestamp: 1,
			},
			model,
		);

		expect(restored).toMatchObject({
			code: "AI_BILLING_REQUIRED",
			message: "quota exhausted",
			retryable: false,
			statusCode: 402,
			providerCode: "insufficient_quota",
		});
	});

	it("classifies missing credentials as non-retryable authentication failures", () => {
		expect(() => requireProviderCredential(model, undefined)).toThrowError(
			expect.objectContaining({
				code: "AI_AUTHENTICATION_FAILED",
				retryable: false,
				provider: "test-provider",
				modelId: "test-model",
				phase: "resolve",
			}),
		);
	});
	it.each([
		[400, "AI_INVALID_REQUEST", true],
		[401, "AI_AUTHENTICATION_FAILED", true],
		[402, "AI_TRANSPORT_FAILED", true],
		[403, "AI_PERMISSION_DENIED", true],
		[404, "AI_INVALID_REQUEST", true],
		[408, "AI_TIMEOUT", true],
		[409, "AI_INVALID_REQUEST", true],
		[418, "AI_TRANSPORT_FAILED", true],
		[422, "AI_INVALID_REQUEST", true],
		[429, "AI_RATE_LIMITED", true],
		[503, "AI_TRANSPORT_FAILED", true],
	] as const)("maps HTTP %i to %s", (status, code, retryable) => {
		const source = Object.assign(new Error("provider failed"), { status });
		const result = normalizeProviderError(source, model);

		expect(result).toMatchObject({
			code,
			retryable,
			statusCode: status,
			provider: "test-provider",
			modelId: "test-model",
		});
		expect(result.cause).toBe(source);
	});

	it("recognizes context overflow before generic invalid requests", () => {
		const source = Object.assign(new Error("context_length_exceeded"), { status: 400 });

		expect(normalizeProviderError(source, model)).toMatchObject({
			code: "AI_CONTEXT_OVERFLOW",
			retryable: false,
			statusCode: 400,
		});
	});

	it("respects a structured context overflow even when its description is generic", () => {
		const error = { status: 400, error: { code: "context_length_exceeded", message: "invalid request" } };
		expect(normalizeProviderError(error, model)).toMatchObject({ code: "AI_CONTEXT_OVERFLOW", retryable: false });
	});

	it("preserves an existing structured AI error", () => {
		const source = new AIError("AI_STREAM_PROTOCOL_FAILED", "malformed event");

		expect(normalizeProviderError(source, model)).toBe(source);
	});

	it("allows recovery from unknown statusless transport errors", () => {
		expect(normalizeProviderError(new Error("socket closed"), model)).toMatchObject({
			code: "AI_TRANSPORT_FAILED",
			retryable: true,
			message: "socket closed",
		});
	});

	it("preserves a statusless SDK retryable HTTP failure for recovery", () => {
		expect(normalizeProviderError(new Error("Retryable HTTP Error: Internal Server Error"), model)).toMatchObject({
			code: "AI_TRANSPORT_FAILED",
			retryable: true,
			message: "Retryable HTTP Error: Internal Server Error",
		});
	});

	it("extracts Google provider diagnostics from a JSON error message", () => {
		const payload = {
			error: {
				code: 503,
				message: "No capacity available for model gpt-oss-120b-medium",
				status: "UNAVAILABLE",
				details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }],
			},
		};
		const source = Object.assign(new Error(JSON.stringify(payload)), { name: "ApiError", status: 503 });

		expect(normalizeProviderError(source, model)).toMatchObject({
			code: "AI_TRANSPORT_FAILED",
			message: "No capacity available for model gpt-oss-120b-medium",
			statusCode: 503,
			providerCode: "MODEL_CAPACITY_EXHAUSTED",
			responseBodyPreview: JSON.stringify(payload),
			retryable: true,
		});
	});

	it("extracts Anthropic-style nested SDK error diagnostics", () => {
		const source = Object.assign(new Error("503 upstream request failed"), {
			status: 503,
			error: {
				error: {
					message: "Provider is overloaded",
					type: "overloaded_error",
				},
			},
		});

		expect(normalizeProviderError(source, model)).toMatchObject({
			message: "Provider is overloaded",
			statusCode: 503,
			providerCode: "overloaded_error",
			responseBodyPreview: '{"error":{"message":"Provider is overloaded","type":"overloaded_error"}}',
			retryable: true,
		});
	});

	it.each([
		[Object.assign(new Error("connection failed"), { name: "APIConnectionError" })],
		[new TypeError("fetch failed")],
		[
			Object.assign(new Error("request failed"), {
				cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
			}),
		],
	])("marks known statusless network failures as retryable", (source) => {
		expect(normalizeProviderError(source, model)).toMatchObject({
			code: "AI_TRANSPORT_FAILED",
			retryable: true,
		});
	});

	it("does not retry quota exhaustion reported as HTTP 429", () => {
		const source = Object.assign(new Error("insufficient_quota: account has no remaining credits"), { status: 429 });

		expect(normalizeProviderError(source, model)).toMatchObject({
			code: "AI_BILLING_REQUIRED",
			retryable: false,
			statusCode: 429,
		});
	});

	it.each([
		[401, "余额不足。请前往计费页面充值"],
		[402, "credit balance is too low"],
		[429, "Token Plan 5h 窗口额度已用尽"],
		[429, "余额不足，请于每分钟刷新后查看最新余额"],
		[402, "Your account balance is insufficient"],
		[503, "剩余可用额度为零"],
		[429, "You exceeded your current quota, please check your plan and billing details"],
		[429, "quota exhausted"],
	] as const)("prioritizes explicit billing signals over HTTP %i", (status, message) => {
		const source = Object.assign(new Error(message), { status });

		expect(normalizeProviderError(source, model)).toMatchObject({
			code: "AI_BILLING_REQUIRED",
			retryable: false,
			statusCode: status,
		});
	});

	it.each([
		[402, "payment required"],
		[502, "窗口额度查询超时"],
		[503, "Token Plan billing service unavailable"],
		[429, "quota exceeded per minute"],
		[429, "每分钟请求配额已用尽，请稍后重试"],
		[429, "quota exceeded, please retry in 2 seconds"],
		[429, "Per-minute quota exhausted"],
		[429, "Quota exceeded for quota metric 'Requests' and limit 'Requests per minute'"],
		[429, "resource exhausted"],
	] as const)("does not infer depleted credit from %i %s", (status, message) => {
		expect(isProviderBillingFailure(message, status)).toBe(false);
		expect(isRetryableProviderFailure(message, status)).toBe(true);
		expect(normalizeProviderError({ status, message }, model).retryable).toBe(true);
	});

	it("does not let generic gateway rate-limit codes mask explicit plan depletion", () => {
		expect(isProviderBillingFailure("套餐额度已耗尽", 429, "rate_limit_error")).toBe(true);
		expect(isProviderBillingFailure("Rate limited", 429, "quota_exhausted")).toBe(true);
		expect(isProviderBillingFailure("每分钟配额已用尽", 429, "rate_limit_error")).toBe(false);
	});

	it.each(["insufficient_balance", "insufficient_quota", "quota_exhausted", "credit_balance_too_low"])(
		"stops on explicit billing code %s even if the transport suggests retrying",
		(code) => {
			const error = { status: 503, error: { code, message: "gateway failed" }, retryable: true };
			expect(normalizeProviderError(error, model)).toMatchObject({ code: "AI_BILLING_REQUIRED", retryable: false });
		},
	);

	it("does not recover a cancelled fetch as a statusless gateway failure", () => {
		expect(normalizeProviderError(new DOMException("cancelled", "AbortError"), model)).toMatchObject({
			code: "AI_ABORTED",
			retryable: false,
		});
	});

	it("preserves Vercel-style safe response diagnostics", () => {
		const source = Object.assign(new Error("gateway overloaded"), {
			statusCode: 503,
			code: "overloaded_error",
			url: "https://provider.test/v1/chat?api_key=should-not-leak",
			responseHeaders: {
				"x-request-id": "req-123",
				"retry-after": "2",
				authorization: "should-not-leak",
			},
			responseBody: JSON.stringify({ error: { type: "overloaded_error" } }),
		});

		const result = normalizeProviderError(source, model);

		expect(result).toMatchObject({
			code: "AI_TRANSPORT_FAILED",
			statusCode: 503,
			providerCode: "overloaded_error",
			requestId: "req-123",
			retryAfterMs: 2_000,
			url: "https://provider.test/v1/chat",
			responseHeaders: { "x-request-id": "req-123", "retry-after": "2" },
			responseBodyPreview: '{"error":{"type":"overloaded_error"}}',
		});
		expect(result.responseHeaders).not.toHaveProperty("authorization");
	});

	it("reads nested SDK response status and request id", () => {
		const source = {
			message: "upstream rejected request",
			response: { status: 429, headers: { "x-request-id": "req-nested", "retry-after": "1" } },
		};

		expect(normalizeProviderError(source, model)).toMatchObject({
			code: "AI_RATE_LIMITED",
			statusCode: 429,
			responseHeaders: { "x-request-id": "req-nested", "retry-after": "1" },
			retryAfterMs: 1_000,
		});
	});
});
