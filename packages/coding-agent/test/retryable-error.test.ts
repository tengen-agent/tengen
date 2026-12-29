import { describe, expect, it } from "vitest";
import { classifyRuntimeFailure, isRetryableRuntimeError } from "../src/execution/failure-classification.js";

describe("runtime failure classification", () => {
	it.each([
		["prompt is too long: 101 tokens > 100 maximum", "input-too-large"],
		["HTTP 429 too many requests", "transient"],
		["No capacity available: MODEL_CAPACITY_EXHAUSTED", "transient"],
		["ECONNRESET", "transient"],
		["WebSocket closed 1006 before terminal response", "transient"],
		["502 窗口额度查询超时", "transient"],
		["429 quota exceeded per minute", "transient"],
		["502 套餐额度已耗尽", "permanent"],
		["invalid API key", "permanent"],
		["AbortError: cancelled", "aborted"],
	] as const)("classifies %s", (message, expected) => {
		expect(classifyRuntimeFailure(new Error(message))).toBe(expected);
	});

	it("keeps quota exhaustion non-retryable", () => {
		expect(isRetryableRuntimeError("429 insufficient_quota: exceeded your current quota")).toBe(false);
	});
});
