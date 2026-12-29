import type { Message, TextContent } from "@tengen/ai";
import type { QueueChangedEvent, RuntimeTurnPromptOutcome, SessionEvent } from "../contracts.js";
import { runtimeError } from "../errors.js";
import type { RuntimeFailure } from "../failure-contract.js";
import { runtimeFailureFromAIErrorDetails } from "../failure-projection.js";
import type {
	KernelEvent,
	QueueChangedKernelEvent,
	QueuedSessionInput,
	SessionSendResult,
} from "../kernel/contracts.js";
import type { RuntimeSessionObservationEvent } from "../session-observation.js";
import { baseSessionEvent, mapRuntimeSessionObservationEvent } from "./session-events.js";

/** 装配重试策略前后使用同一回执语义；取消发生在写入之前时不存在持久化 Turn。 */
export function mapKernelPromptOutcome(result: SessionSendResult): RuntimeTurnPromptOutcome {
	switch (result.status) {
		case "queued":
			return { status: "queued", pendingCount: result.pendingCount, queueItemId: result.id };
		case "handled":
			return { status: "handled" };
		case "cancelled":
			return { status: "cancelled", ...(result.started !== false ? { turnId: result.turnId } : {}) };
		case "failed":
			return { status: "failed", turnId: result.turnId, error: result.error };
		case "completed":
			return { status: "completed", turnId: result.turnId };
	}
}

/** 将 Kernel EventSink 事件适配为宿主 SessionEvent。 */
export function mapKernelEventToSessionEvents(event: KernelEvent): SessionEvent[] {
	if (event.type === "turn.started") {
		return [
			{
				...baseSessionEvent(event.sessionId, "runtime-core", event.timestamp),
				type: "conversation.turn.started",
				turnId: event.turnId,
			},
		];
	}

	if (event.type === "conversation.continued") {
		return [
			{
				...baseSessionEvent(event.sessionId, "runtime-core", event.timestamp),
				type: "session.path_changed",
				previousSessionId: event.sourceSessionId,
				previousPath: event.sourceSessionPath,
				path: event.sessionPath,
				reason: event.reason,
			},
		];
	}

	if (event.type === "session.observation") {
		return [
			mapRuntimeSessionObservationEvent(event.sessionId, event.observation, event.timestamp, {
				turnId: event.turnId,
			}),
		];
	}

	if (event.type === "message.appended") {
		// 与历史投影一致：内部续跑参与模型执行和持久化，不作为用户发言发布或回放。
		if (event.message.role === "user" && event.origin?.kind === "continuation") return [];
		const committed: SessionEvent[] = event.messageId
			? [
					{
						...baseSessionEvent(event.sessionId, "runtime-core", event.timestamp),
						type: "conversation.message.appended",
						turnId: event.turnId,
						messageId: event.messageId,
						message: event.message,
					},
				]
			: [];
		if (event.message.role !== "assistant") return committed;
		return [
			...committed,
			...assistantMessageObservations(event.message, event.turnId, event.failure).map((observation) =>
				mapRuntimeSessionObservationEvent(event.sessionId, observation, event.timestamp, {
					turnId: event.turnId,
				}),
			),
		];
	}

	if (event.type === "context.compacted") {
		const record = event.record;
		const reason = "reason" in record ? record.reason : undefined;
		if (reason !== "manual" && reason !== "threshold" && reason !== "overflow") return [];
		return [
			mapRuntimeSessionObservationEvent(
				event.sessionId,
				{
					type: "compaction.end",
					success: true,
					reason,
					...("tokensBefore" in record ? { tokensBefore: record.tokensBefore } : {}),
					source: "agent",
				},
				event.timestamp,
			),
		];
	}

	if (event.type === "queue.changed") {
		return [
			{
				...baseSessionEvent(event.sessionId, "runtime-core", event.timestamp),
				type: "queue.changed",
				...queueStateView(event.snapshot, (input) =>
					input.message ? messageText(input.message) : (input.request?.displayText ?? ""),
				),
				snapshot: queueSidecarSnapshot(event.snapshot),
			},
		];
	}

	if (event.type === "turn.cancelled") {
		return [
			{
				...baseSessionEvent(event.sessionId, "runtime-core", event.timestamp),
				type: "conversation.turn.cancelled",
				turnId: event.turnId,
				...(event.reason ? { reason: event.reason } : {}),
			},
			mapRuntimeSessionObservationEvent(
				event.sessionId,
				{ type: "lifecycle", phase: "aborted", source: "runtime-core" },
				event.timestamp,
				{ turnId: event.turnId },
			),
			mapRuntimeSessionObservationEvent(
				event.sessionId,
				{ type: "lifecycle", phase: "agent_end", source: "runtime-core" },
				event.timestamp,
				{ turnId: event.turnId },
			),
		];
	}

	if (event.type === "turn.execution_failed") {
		const failure = event.error;
		return [
			mapRuntimeSessionObservationEvent(
				event.sessionId,
				{
					type: "error",
					turnId: event.turnId,
					error: {
						code: failure.code,
						message: failure.message,
						retryable: failure.retryable,
						origin: failure.origin,
						...(failure.details ? { details: failure.details } : {}),
					},
					source: "runtime-core",
				},
				event.timestamp,
			),
			mapRuntimeSessionObservationEvent(
				event.sessionId,
				{ type: "lifecycle", phase: "agent_end", source: "runtime-core" },
				event.timestamp,
				{ turnId: event.turnId },
			),
		];
	}

	if (event.type === "turn.failed") {
		const failure = event.error;
		return [
			mapRuntimeSessionObservationEvent(
				event.sessionId,
				{
					type: "error",
					turnId: event.turnId,
					error: {
						code: failure.code,
						message: failure.message,
						retryable: failure.retryable ?? false,
						origin: failure.origin ?? "runtime",
						...(failure.details ? { details: failure.details } : {}),
					},
					source: "runtime-core",
				},
				event.timestamp,
			),
			{
				...baseSessionEvent(event.sessionId, "runtime-core", event.timestamp),
				type: "conversation.turn.failed",
				turnId: event.turnId,
				error: {
					code: failure.code,
					message: failure.message,
					retryable: failure.retryable ?? false,
					origin: failure.origin ?? "runtime",
					...(failure.details ? { details: failure.details } : {}),
				},
			},
			mapRuntimeSessionObservationEvent(
				event.sessionId,
				{
					type: "lifecycle",
					phase: "agent_end",
					source: "runtime-core",
				},
				event.timestamp,
				{ turnId: event.turnId },
			),
		];
	}

	if (event.type === "turn.completed") {
		return [
			{
				...baseSessionEvent(event.sessionId, "runtime-core", event.timestamp),
				type: "conversation.turn.completed",
				turnId: event.turnId,
				stopReason: event.stopReason,
			},
		];
	}

	return [];
}

/** 附加会话与实时事件共用同一投影，内部续跑信号不能变成用户消息。 */
export function queueStateView(
	snapshot: QueueChangedKernelEvent["snapshot"],
	displayText: (input: QueuedSessionInput) => string,
): Pick<QueueChangedEvent, "paused" | "stopRequestedTurnId" | "entries"> {
	return {
		paused: snapshot.paused,
		...(snapshot.stopRequestedTurnId ? { stopRequestedTurnId: snapshot.stopRequestedTurnId } : {}),
		entries: snapshot.entries
			.filter((entry) => !entry.internal)
			.map((entry) => ({
				id: entry.id,
				behavior: entry.behavior,
				...(entry.pendingAtCheckpoint ? { pendingAtCheckpoint: true } : {}),
				kind: entry.input.operation?.type === "context.compact" ? "context_compaction" : "message",
				displayText: displayText(entry.input),
			})),
	};
}

/** 永久保留排队输入，但重启会话不能重新触发上个回合的停止或插队意图。 */
export function queueSidecarSnapshot(
	snapshot: QueueChangedKernelEvent["snapshot"],
): QueueChangedKernelEvent["snapshot"] {
	return {
		paused: snapshot.paused,
		entries: snapshot.entries.map(({ pendingAtCheckpoint: _pending, ...entry }) => entry),
	};
}

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter(
			(part): part is Extract<(typeof message.content)[number], { readonly type: "text" }> => part.type === "text",
		)
		.map((part) => part.text)
		.join("");
}

function assistantMessageObservations(
	message: Extract<Message, { role: "assistant" }>,
	turnId?: string,
	failure?: RuntimeFailure,
): RuntimeSessionObservationEvent[] {
	const observations: RuntimeSessionObservationEvent[] = [
		{
			type: "usage.update",
			input: message.usage.input,
			output: message.usage.output,
			cacheRead: message.usage.cacheRead,
			cacheWrite: message.usage.cacheWrite,
			cacheUsageReporting: message.usage.cacheUsageReporting ?? "unavailable",
			model: { api: message.api, provider: message.provider, id: message.model },
			costTotal: message.usage.cost.total,
			contextPercent: null,
			contextTokens: message.usage.input + message.usage.output + message.usage.cacheRead + message.usage.cacheWrite,
			contextWindow: 0,
			source: "agent",
		},
	];

	if (message.stopReason === "error") {
		const errorText =
			extractAssistantText(message.content) ||
			(message as Message & { errorMessage?: string }).errorMessage ||
			"Assistant response ended with error";
		const messageFailure = message.failure ? runtimeFailureFromAIErrorDetails(message.failure) : undefined;
		observations.push({
			type: "error",
			...(turnId ? { turnId } : {}),
			error: failure ?? messageFailure ?? runtimeError("INTERNAL_ERROR", errorText, false, "provider"),
			source: "agent",
		});
	} else if (message.stopReason === "aborted") {
		observations.push({ type: "lifecycle", phase: "aborted", source: "runtime-core" });
	}

	return observations;
}

function extractAssistantText(content: Message["content"]): string {
	if (typeof content === "string") return content;
	return content
		.filter((item): item is TextContent => item.type === "text")
		.map((item) => item.text)
		.join("");
}
