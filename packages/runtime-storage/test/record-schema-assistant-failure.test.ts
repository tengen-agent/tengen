import { describe, expect, it } from "vitest";
import {
	CONVERSATION_SCHEMA_VERSION,
	isStoredSessionEvent,
	readConversationEventRecord,
} from "../src/conversation/index.js";

const assistantErrorEvent = (failure: Record<string, unknown>) => ({
	type: "message.appended" as const,
	sessionId: "session-1",
	turnId: "turn-1",
	messageId: "assistant-1",
	message: {
		role: "assistant" as const,
		content: [],
		api: "anthropic-messages",
		provider: "custom-anthropic",
		model: "model-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error" as const,
		errorMessage: "invalid response",
		failure,
		timestamp: 1,
	},
	timestamp: 1,
});

describe("assistant failure schema", () => {
	it("round-trips request diagnostics and only admits retry outcomes on runtime failures", () => {
		const diagnostics = {
			api: "openai-responses",
			transport: "sse",
			durationMs: 30,
			firstEventMs: 0,
			faultLocation: "upstream",
			phase: "stream",
			providerCode: "upstream_timeout",
		};
		const error = { code: "AI_TRANSPORT_FAILED", message: "timeout", retryable: true };
		const details = { ...diagnostics, retryAttempts: 2, retryStopReason: "attempts-exhausted" };
		const event = {
			...assistantErrorEvent({ ...error, ...diagnostics }),
			failure: { ...error, origin: "provider", details },
		};
		expect(isStoredSessionEvent(event)).toBe(true);
		expect(
			readConversationEventRecord({
				recordType: "conversation.event",
				schemaVersion: CONVERSATION_SCHEMA_VERSION,
				sequence: 1,
				event,
				documentEntry: null,
			})?.event,
		).toEqual(event);
		expect(isStoredSessionEvent(assistantErrorEvent({ ...error, ...details }))).toBe(false);
		for (const invalid of [
			{ durationMs: -1 },
			{ transport: "auto" },
			{ api: "https://example.test" },
			{ faultLocation: "guess" },
			{ retryAttempts: 1.5 },
			{ retryStopReason: "raw" },
		]) {
			expect(
				isStoredSessionEvent({ ...event, failure: { ...event.failure, details: { ...details, ...invalid } } }),
			).toBe(false);
		}
	});
	it("accepts provider response validation diagnostics on a terminal error message", () => {
		expect(
			isStoredSessionEvent(
				assistantErrorEvent({
					code: "AI_RESPONSE_VALIDATION_FAILED",
					message: "invalid response",
					retryable: false,
					provider: "custom-anthropic",
					responseValidation: {
						payloadType: "message_start",
						errors: [{ path: "/message/usage", message: "Expected object", received: "null" }],
					},
				}),
			),
		).toBe(true);
	});

	it("rejects unknown fields inside response validation diagnostics", () => {
		expect(
			isStoredSessionEvent(
				assistantErrorEvent({
					code: "AI_RESPONSE_VALIDATION_FAILED",
					message: "invalid response",
					retryable: false,
					responseValidation: { payloadType: "message_start", errors: [], raw: "{}" },
				}),
			),
		).toBe(false);
	});
});
