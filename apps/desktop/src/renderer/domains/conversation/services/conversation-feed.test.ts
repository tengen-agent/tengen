// @vitest-environment jsdom

import { conversationItemRenderKey, createConversationUserMessage } from "@shared/conversation";
import {
	type ChatConversationItem,
	type ConversationFeedState,
	createConversationFeedState,
} from "@shared/store/chat-atoms";
import type { AssistantMessage, AssistantMessageEvent } from "@tengen/ai";
import type { HistoryEntry, SessionEvent } from "@tengen/runtime-core";
import { describe, expect, it } from "vitest";
import { projectToolTiming } from "../components/blocks/tool-views/shared/tool-timing";
import { fullHistoryToChat } from "./chat-service";
import { type ConversationFeedAction, conversationFeedOutbox, reduceConversationFeed } from "./conversation-feed";

const RUNTIME = "runtime-1";
let eventCounter = 0;

function base(timestamp: number) {
	eventCounter += 1;
	return {
		schemaVersion: 1 as const,
		sessionId: RUNTIME,
		eventId: `event-${eventCounter}`,
		timestamp,
	};
}

const turnStarted = (turnId: string, timestamp: number): SessionEvent => ({
	...base(timestamp),
	channel: "runtime",
	source: "runtime-core",
	type: "conversation.turn.started",
	turnId,
});

const turnEnded = (
	type: "conversation.turn.completed" | "conversation.turn.cancelled",
	turnId: string,
	timestamp: number,
): SessionEvent =>
	({
		...base(timestamp),
		channel: "runtime",
		source: "runtime-core",
		type,
		turnId,
		...(type === "conversation.turn.completed" ? { stopReason: "stop" } : {}),
	}) as SessionEvent;

const userAppended = (turnId: string, messageId: string, text: string, timestamp: number): SessionEvent => ({
	...base(timestamp),
	channel: "runtime",
	source: "runtime-core",
	type: "conversation.message.appended",
	turnId,
	messageId,
	message: { role: "user", content: [{ type: "text", text }], timestamp },
});

const modelRequest = (turnId: string, modelCallIndex: number, timestamp: number): SessionEvent => ({
	...base(timestamp),
	channel: "runtime",
	source: "agent",
	type: "model.request.started",
	turnId,
	modelCallIndex,
});

function assistant(content: AssistantMessage["content"], stopReason = "toolUse"): AssistantMessage {
	return { role: "assistant", content, stopReason, timestamp: 0, usage: undefined } as unknown as AssistantMessage;
}

function assistantEvent(turnId: string, modelCallIndex: number, event: AssistantMessageEvent, timestamp: number) {
	return {
		...event,
		...base(timestamp),
		channel: "assistant",
		source: "agent",
		turnId,
		modelCallIndex,
	} as SessionEvent;
}

const textDelta = (turnId: string, call: number, delta: string, timestamp: number) =>
	assistantEvent(
		turnId,
		call,
		{ type: "text_delta", contentIndex: 0, delta, partial: assistant([{ type: "text", text: delta }]) },
		timestamp,
	);

const toolCallStart = (turnId: string, call: number, toolCallId: string, timestamp: number) => {
	const partial = assistant([
		{ type: "text", text: "first" },
		{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "ls" } },
	]);
	return assistantEvent(turnId, call, { type: "toolcall_start", contentIndex: 1, partial }, timestamp);
};

const toolStart = (toolCallId: string, timestamp: number): SessionEvent => ({
	...base(timestamp),
	channel: "runtime",
	source: "tool",
	type: "tool.start",
	toolCallId,
	toolName: "bash",
	args: { command: "ls" },
	startedAt: timestamp,
});

const toolEnd = (toolCallId: string, timestamp: number): SessionEvent => ({
	...base(timestamp),
	channel: "runtime",
	source: "tool",
	type: "tool.end",
	toolCallId,
	toolName: "bash",
	result: { content: [{ type: "text", text: "a.txt" }] },
	isError: false,
	startedAt: timestamp - 10,
	durationMs: 10,
	phases: [],
});

const compactionStart = (timestamp: number, reason: "threshold" | "manual" = "threshold"): SessionEvent => ({
	...base(timestamp),
	channel: "runtime",
	source: "runtime-core",
	type: "compaction.start",
	reason,
});

const compactionEnd = (
	timestamp: number,
	outcome: { readonly success?: boolean; readonly cancelled?: boolean; readonly reason?: "threshold" | "manual" } = {},
): SessionEvent => ({
	...base(timestamp),
	channel: "runtime",
	source: "runtime-core",
	type: "compaction.end",
	reason: outcome.reason ?? "threshold",
	success: outcome.success ?? true,
	...(outcome.cancelled ? { cancelled: true } : {}),
	tokensBefore: 120_000,
});

function reduce(state: ConversationFeedState, ...actions: ConversationFeedAction[]): ConversationFeedState {
	return actions.reduce(reduceConversationFeed, state);
}

function events(...list: SessionEvent[]): ConversationFeedAction {
	return { type: "runtime.events", runtimeId: RUNTIME, events: list };
}

function optimisticUser(id: string, text: string): ReturnType<typeof createConversationUserMessage> {
	return createConversationUserMessage({ id, text, deliveryPhase: "pending", timestamp: 1 });
}

/** What a user sees: identity, kind, lifecycle and visible content. */
function visible(items: readonly ChatConversationItem[]) {
	return items.map((item) => {
		if (item.kind === "user") return { id: item.id, kind: item.kind, text: item.text };
		if (item.kind === "agent") {
			return {
				id: item.id,
				kind: item.kind,
				phase: item.phase,
				blocks: item.blocks.map((block) =>
					block.type === "tool_call"
						? `${block.type}:${block.toolCallId}:${block.status}`
						: block.type === "compaction"
							? `${block.type}:${block.status}`
							: `${block.type}:${"text" in block ? block.text : ""}`,
				),
			};
		}
		return { id: item.id, kind: item.kind };
	});
}

function freshFeed(): ConversationFeedState {
	return createConversationFeedState(RUNTIME);
}

describe("conversation feed", () => {
	it("streams a sent message and its reply into items keyed by Turn identity", () => {
		const state = reduce(
			freshFeed(),
			{ type: "user.sent", message: optimisticUser("u1", "hi") },
			events(
				turnStarted("t1", 10),
				userAppended("t1", "u1", "hi", 11),
				modelRequest("t1", 0, 12),
				textDelta("t1", 0, "hel", 13),
				textDelta("t1", 0, "lo", 14),
				turnEnded("conversation.turn.completed", "t1", 20),
			),
		);

		expect(visible(state.items)).toEqual([
			{ id: "u1", kind: "user", text: "hi" },
			{ id: "assistant:t1:1", kind: "agent", phase: "completed", blocks: ["text:hello"] },
		]);
		expect(state.activeTurnId).toBeNull();
		expect(conversationFeedOutbox(state).visible).toEqual([]);
	});

	it("applies each sequenced Runtime event once", () => {
		const batch = events(
			{ ...turnStarted("t1", 10), sequence: 1 },
			{ ...textDelta("t1", 0, "once", 11), sequence: 2 },
		);
		const once = reduce(freshFeed(), batch);
		expect(reduce(once, batch)).toBe(once);
		expect(visible(once.items)).toEqual([
			{ id: "assistant:t1:0", kind: "agent", phase: "streaming", blocks: ["text:once"] },
		]);
	});

	it("never lets a late terminal event of an old Turn settle the running Turn", () => {
		const state = reduce(
			freshFeed(),
			events(
				turnStarted("t1", 10),
				turnEnded("conversation.turn.completed", "t1", 11),
				turnStarted("t2", 12),
				textDelta("t2", 0, "still going", 13),
				turnEnded("conversation.turn.cancelled", "t1", 14),
			),
		);

		const running = state.items.find((item) => item.id === "assistant:t2:0");
		expect(running).toMatchObject({ phase: "streaming" });
		expect(state.activeTurnId).toBe("t2");
	});

	it("adopts the pending first-send draft without remounting its row", () => {
		const pending = reduce(
			createConversationFeedState(),
			{ type: "user.sent", message: optimisticUser("u1", "hi") },
			{ type: "turn.pending", startedAt: 5 },
		);
		const draftKey = conversationItemRenderKey(pending.items[1]);
		const state = reduce(
			pending,
			{ type: "feed.bound", runtimeId: RUNTIME },
			events(turnStarted("t1", 10), userAppended("t1", "u1", "hi", 11)),
		);

		expect(state.items.map((item) => item.id)).toEqual(["u1", "assistant:t1:1"]);
		expect(conversationItemRenderKey(state.items[1])).toBe(draftKey);
		expect(state.items[1]).toMatchObject({ phase: "streaming", startedAt: 5 });
	});

	it("discards an unadopted pending draft on cancel without touching a started Turn", () => {
		const pending = reduce(
			freshFeed(),
			{ type: "user.sent", message: optimisticUser("u1", "hi") },
			{ type: "turn.pending", startedAt: 5 },
		);
		const cancelled = reduce(
			pending,
			{ type: "turn.pending.discarded", runtimeId: RUNTIME },
			{ type: "user.discarded", runtimeId: RUNTIME, id: "u1" },
		);
		expect(cancelled.items).toEqual([]);

		const running = reduce(freshFeed(), events(turnStarted("t1", 10), userAppended("t1", "u1", "hi", 11)));
		expect(reduce(running, { type: "turn.pending.discarded", runtimeId: RUNTIME })).toBe(running);
	});

	it("keeps a queued send's editor snapshot until the Kernel appends it", () => {
		const queued = {
			...optimisticUser("u2", "later"),
			inputSegments: [{ kind: "text" as const, text: "later" }],
		};
		const waiting = reduce(freshFeed(), events(turnStarted("t1", 10)), {
			type: "user.queued",
			runtimeId: RUNTIME,
			message: queued,
		});
		expect(waiting.items.some((item) => item.id === "u2")).toBe(false);

		const state = reduce(waiting, events(userAppended("t1", "u2", "later", 20)));
		const user = state.items.find((item) => item.id === "u2");
		expect(user).toMatchObject({ kind: "user", deliveryPhase: "completed", inputSegments: queued.inputSegments });
		expect(state.queuedUsers).toEqual([]);
		expect(state.items.at(-1)?.id).toBe("assistant:t1:1");
	});

	it("keeps renderer-only items after the item they followed when history arrives", () => {
		const durable = fullHistoryToChat([
			{
				type: "message",
				entryId: "e1",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "one", timestamp: 1 },
			},
			{ type: "message", entryId: "e2", turnId: "t1", message: assistant([{ type: "text", text: "a" }], "stop") },
		] as HistoryEntry[]);
		const withLocalFailure = reduce(
			freshFeed(),
			{ type: "history.loaded", items: durable, revision: 1 },
			{ type: "user.sent", message: optimisticUser("u2", "rejected") },
			{ type: "user.failed", id: "u2" },
			{ type: "error.appended", message: "No API key", timestamp: 3 },
		);
		const later = fullHistoryToChat([
			...([
				{
					type: "message",
					entryId: "e1",
					messageId: "u1",
					turnId: "t1",
					message: { role: "user", content: "one", timestamp: 1 },
				},
				{ type: "message", entryId: "e2", turnId: "t1", message: assistant([{ type: "text", text: "a" }], "stop") },
				{
					type: "message",
					entryId: "e3",
					messageId: "u3",
					turnId: "t3",
					message: { role: "user", content: "three", timestamp: 4 },
				},
			] as HistoryEntry[]),
		]);

		const state = reduce(withLocalFailure, { type: "history.loaded", items: later, revision: 2 });
		expect(state.items.map((item) => item.id)).toEqual(["u1", "assistant:t1:1", "u2", "local:1", "u3"]);
		expect(conversationFeedOutbox(state).visible).toEqual([]);
	});

	it("keeps a leading non-durable message before the first durable message when history arrives", () => {
		const live = reduce(
			freshFeed(),
			{ type: "user.sent", message: { ...optimisticUser("u1", "first"), model: { provider: "cc", id: "opus" } } },
			{ type: "user.sent", message: { ...optimisticUser("u2", "second"), model: { provider: "load", id: "sol" } } },
			events(
				turnStarted("t2", 10),
				userAppended("t2", "u2", "second", 11),
				textDelta("t2", 0, "answer", 12),
				turnEnded("conversation.turn.completed", "t2", 20),
			),
		);
		const durable = fullHistoryToChat([
			{
				type: "message",
				entryId: "e2",
				messageId: "u2",
				turnId: "t2",
				message: { role: "user", content: "second", timestamp: 11 },
			},
			{
				type: "message",
				entryId: "e3",
				turnId: "t2",
				message: { ...assistant([{ type: "text", text: "answer" }], "stop"), provider: "load", model: "sol" },
			},
		] as HistoryEntry[]);

		const state = reduce(live, { type: "history.loaded", runtimeId: RUNTIME, items: durable, revision: 1 });
		expect(state.items.map((item) => item.id)).toEqual(["u1", "u2", "assistant:t2:1"]);
	});

	it("keeps an unconfirmed send at the tail when initial history has no overlap with it", () => {
		const pending = reduce(freshFeed(), { type: "user.sent", message: optimisticUser("u-new", "pending") });
		const history = fullHistoryToChat([
			{
				type: "message",
				entryId: "e1",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "old", timestamp: 1 },
			},
			{ type: "message", entryId: "e2", turnId: "t1", message: assistant([{ type: "text", text: "a" }], "stop") },
		] as HistoryEntry[]);

		const state = reduce(pending, { type: "history.loaded", runtimeId: RUNTIME, items: history, revision: 1 });
		expect(state.items.map((item) => item.id)).toEqual(["u1", "assistant:t1:1", "u-new"]);
	});

	it("merges durable metadata into live rows without changing their DOM keys", () => {
		const live = reduce(
			freshFeed(),
			{ type: "user.sent", message: optimisticUser("u1", "hi") },
			events(
				turnStarted("t1", 10),
				userAppended("t1", "u1", "hi", 11),
				textDelta("t1", 0, "reply", 12),
				turnEnded("conversation.turn.completed", "t1", 20),
			),
		);
		expect(live.items[0]).toMatchObject({ id: "u1", entryId: undefined });
		const keys = live.items.map(conversationItemRenderKey);
		const durable = fullHistoryToChat([
			{
				type: "message",
				entryId: "event-7",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "hi", timestamp: 11 },
			},
			{
				type: "message",
				entryId: "event-8",
				turnId: "t1",
				message: assistant([{ type: "text", text: "reply" }], "stop"),
			},
		] as HistoryEntry[]);

		const state = reduce(live, { type: "history.loaded", runtimeId: RUNTIME, items: durable, revision: 1 });
		expect(state.items.map(conversationItemRenderKey)).toEqual(keys);
		expect(state.items[0]).toMatchObject({ entryId: "event-7", deliveryPhase: "completed" });
		expect(state.items[1]).toMatchObject({ entryId: "event-8", phase: "completed" });
		// Same content under the same deterministic block ids: the block rows are reused too.
		expect(state.items[1]?.kind === "agent" && state.items[1].blocks).toEqual(
			live.items[1]?.kind === "agent" && live.items[1].blocks,
		);
	});

	it("stores the durable entryId carried on conversation.message.appended", () => {
		const live = reduce(
			freshFeed(),
			{ type: "user.sent", message: optimisticUser("u1", "hi") },
			events(turnStarted("t1", 10), {
				...userAppended("t1", "u1", "hi", 11),
				entryId: "event-2",
			} as SessionEvent),
		);
		expect(live.items[0]).toMatchObject({ id: "u1", entryId: "event-2", deliveryPhase: "completed" });
	});

	it("ignores history responses older than the snapshot it applied", () => {
		const newer = reduce(freshFeed(), {
			type: "history.loaded",
			items: [createConversationUserMessage({ id: "u1", text: "new" })],
			revision: 2,
		});
		expect(reduce(newer, { type: "history.loaded", items: [], revision: 1 })).toBe(newer);
	});

	it("ignores writes scoped to another Runtime", () => {
		const state = freshFeed();
		expect(reduce(state, { type: "runtime.events", runtimeId: "runtime-2", events: [turnStarted("t9", 1)] })).toBe(
			state,
		);
	});

	it("rejoining a running Turn shows exactly what staying would have shown, whenever history was read", () => {
		const turn = [
			turnStarted("t1", 10),
			userAppended("t1", "u1", "go", 11),
			modelRequest("t1", 0, 12),
			textDelta("t1", 0, "first", 13),
			toolCallStart("t1", 0, "call-1", 14),
			toolStart("call-1", 15),
			toolEnd("call-1", 16),
			modelRequest("t1", 1, 17),
			textDelta("t1", 1, "second", 18),
		];
		const stayed = reduce(freshFeed(), { type: "user.sent", message: optimisticUser("u1", "go") }, events(...turn));

		const user = {
			type: "message",
			entryId: "e1",
			messageId: "u1",
			turnId: "t1",
			message: { role: "user", content: "go", timestamp: 11 },
		};
		const firstCall = {
			type: "message",
			entryId: "e2",
			turnId: "t1",
			message: assistant([
				{ type: "text", text: "first" },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
			]),
		};
		const toolResult = {
			type: "message",
			entryId: "e3",
			turnId: "t1",
			message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: "a.txt", timestamp: 16 },
		};
		// The history projection can run ahead of the events, so the snapshot may
		// already contain the second call although its deltas are replayed too.
		const secondCall = {
			type: "message",
			entryId: "e4",
			turnId: "t1",
			message: assistant([{ type: "text", text: "second" }]),
		};
		for (const entries of [[user], [user, firstCall, toolResult], [user, firstCall, toolResult, secondCall]]) {
			const rejoined = reduce(
				freshFeed(),
				{
					type: "feed.attached",
					runtimeId: RUNTIME,
					items: fullHistoryToChat(entries as HistoryEntry[]),
					revision: 1,
					runningTurnId: "t1",
				},
				events(...turn),
			);
			expect(visible(rejoined.items)).toEqual(visible(stayed.items));
			expect(rejoined.activeTurnId).toBe("t1");
		}
	});

	it("rejoining a running Turn keeps queued follow-ups after the reply they followed", () => {
		const turn = [
			turnStarted("t1", 10),
			userAppended("t1", "u1", "go", 11),
			textDelta("t1", 0, "working", 12),
			userAppended("t1", "u2", "also this", 20),
			textDelta("t1", 1, "sure", 21),
			userAppended("t1", "u3", "and that", 30),
			textDelta("t1", 2, "ok", 31),
		];
		const stayed = reduce(freshFeed(), { type: "user.sent", message: optimisticUser("u1", "go") }, events(...turn));
		const userEntry = (entryId: string, messageId: string, text: string, timestamp: number) => ({
			type: "message",
			entryId,
			messageId,
			turnId: "t1",
			message: { role: "user", content: text, timestamp },
		});
		const history = fullHistoryToChat([
			userEntry("e1", "u1", "go", 11),
			{
				type: "message",
				entryId: "e2",
				turnId: "t1",
				message: assistant([{ type: "text", text: "working" }], "stop"),
			},
			userEntry("e3", "u2", "also this", 20),
			{ type: "message", entryId: "e4", turnId: "t1", message: assistant([{ type: "text", text: "sure" }], "stop") },
			userEntry("e5", "u3", "and that", 30),
		] as HistoryEntry[]);

		const rejoined = reduce(
			freshFeed(),
			{ type: "feed.attached", runtimeId: RUNTIME, items: history, revision: 1, runningTurnId: "t1" },
			events(...turn),
		);

		expect(visible(rejoined.items)).toEqual(visible(stayed.items));
		expect(visible(rejoined.items).map((item) => item.id)).toEqual([
			"u1",
			"assistant:t1:1",
			"u2",
			"assistant:t1:2",
			"u3",
			"assistant:t1:3",
		]);
	});

	it("rebuilds a continuation Turn on its own message, never on the previous Turn's", () => {
		const history = fullHistoryToChat([
			{
				type: "message",
				entryId: "e1",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "go", timestamp: 1 },
			},
			{ type: "message", entryId: "e2", turnId: "t1", message: assistant([{ type: "text", text: "done" }], "stop") },
		] as HistoryEntry[]);
		const state = reduce(
			freshFeed(),
			{ type: "feed.attached", items: history, revision: 1, runningTurnId: "t2" },
			events(turnStarted("t2", 50), textDelta("t2", 0, "continuing", 51)),
		);

		expect(visible(state.items)).toEqual([
			{ id: "u1", kind: "user", text: "go" },
			{ id: "assistant:t1:1", kind: "agent", phase: "completed", blocks: ["text:done"] },
			{ id: "assistant:t2:0", kind: "agent", phase: "streaming", blocks: ["text:continuing"] },
		]);
	});

	it("drops a preview's copy of the running Turn and restarts the event sequence on attach", () => {
		const preview = fullHistoryToChat([
			{
				type: "message",
				entryId: "e1",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "go", timestamp: 1 },
			},
			{ type: "message", entryId: "e2", turnId: "t1", message: assistant([{ type: "text", text: "partial" }]) },
		] as HistoryEntry[]);
		const previewed = reduce(
			freshFeed(),
			{ type: "history.loaded", items: preview, revision: 1 },
			events({ ...turnStarted("t0", 0), sequence: 40 }),
		);

		const attached = reduce(previewed, {
			type: "feed.attached",
			items: preview,
			revision: 2,
			runningTurnId: "t1",
		});
		// The running Turn's user message waits for its replayed append, keeping history metadata.
		expect(attached.items.map((item) => item.id)).toEqual([]);
		expect(attached.queuedUsers.map((user) => user.id)).toEqual(["u1"]);
		expect(attached.sequence).toBe(0);
		const replayed = reduce(attached, events(turnStarted("t1", 1), userAppended("t1", "u1", "go", 1)));
		expect(replayed.items.map((item) => item.id)).toEqual(["u1", "assistant:t1:1"]);
		expect(replayed.queuedUsers).toEqual([]);
		expect(reduce(attached, { type: "feed.attached", items: [], revision: 1 })).toBe(attached);
	});

	it("keeps live content of the running Turn when history is read mid-Turn", () => {
		const live = reduce(
			freshFeed(),
			events(
				turnStarted("t1", 10),
				userAppended("t1", "u1", "go", 11),
				textDelta("t1", 0, "persisted", 12),
				assistantEvent(
					"t1",
					0,
					{ type: "done", reason: "toolUse", message: assistant([{ type: "text", text: "persisted" }]) },
					13,
				),
				textDelta("t1", 1, " streaming", 14),
			),
		);
		const history = fullHistoryToChat([
			{
				type: "message",
				entryId: "e1",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "go", timestamp: 11 },
			},
			{
				type: "message",
				entryId: "e2",
				turnId: "t1",
				message: assistant([{ type: "text", text: "persisted" }]),
			},
		] as HistoryEntry[]);

		const state = reduce(live, { type: "history.loaded", items: history, revision: 1 });
		const reply = state.items.find((item) => item.id === "assistant:t1:1");
		expect(reply?.kind === "agent" && reply.text).toBe("persisted streaming");
	});

	it("attaches a Turn failure to that Turn's message, not to the latest one", () => {
		const state = reduce(
			freshFeed(),
			events(turnStarted("t1", 10), turnStarted("t2", 11), {
				...base(12),
				channel: "runtime",
				source: "runtime-core",
				type: "error",
				turnId: "t1",
				retryAttempts: 2,
				error: { code: "PROVIDER_ERROR", message: "rate limited", retryable: true, origin: "provider" },
			} as SessionEvent),
		);
		const failed = state.items.find((item) => item.id === "assistant:t1:0");
		const running = state.items.find((item) => item.id === "assistant:t2:0");
		expect(failed?.kind === "agent" && failed.blocks).toMatchObject([
			{ type: "error", turnId: "t1", text: "rate limited", attempts: 2 },
		]);
		expect(running?.kind === "agent" && running.blocks).toEqual([]);
	});

	it("shows the same local failure once", () => {
		const state = reduce(
			freshFeed(),
			{ type: "user.sent", message: optimisticUser("u1", "hi") },
			{ type: "error.appended", message: "offline", timestamp: 2 },
			{ type: "error.appended", message: "offline", timestamp: 3 },
		);
		const failure = state.items.at(-1);
		expect(failure?.kind === "agent" && failure.blocks.filter((block) => block.type === "error")).toHaveLength(1);
		expect(failure).toMatchObject({ phase: "failed" });
	});

	it("keeps unconfirmed sends in the outbox and drops them once appended", () => {
		const sent = reduce(
			freshFeed(),
			{ type: "user.sent", message: optimisticUser("u1", "hi") },
			{
				type: "user.queued",
				message: optimisticUser("u2", "next"),
			},
		);
		expect(conversationFeedOutbox(sent)).toMatchObject({ visible: [{ id: "u1" }], queued: [{ id: "u2" }] });

		const restored = reduce(createConversationFeedState(), {
			type: "feed.bound",
			runtimeId: RUNTIME,
			outbox: conversationFeedOutbox(sent),
		});
		expect(restored.items.map((item) => item.id)).toEqual(["u1"]);
		expect(restored.queuedUsers.map((user) => user.id)).toEqual(["u2"]);

		const confirmed = reduce(restored, events(turnStarted("t1", 5), userAppended("t1", "u1", "hi", 6)));
		expect(conversationFeedOutbox(confirmed)).toMatchObject({ visible: [], queued: [{ id: "u2" }] });
	});

	it("工具完成后刷新历史保留执行时间，带零耗时的最终记录仍优先", () => {
		const live = reduce(
			freshFeed(),
			events(
				turnStarted("t1", 1),
				toolCallStart("t1", 0, "call", 2),
				toolStart("call", 10),
				toolEnd("call", 20),
				turnEnded("conversation.turn.completed", "t1", 30),
			),
		);
		const reply = live.items.at(-1);
		if (reply?.kind !== "agent") throw new Error("缺少工具消息");
		const block = reply.blocks.find((part) => part.type === "tool_call");
		expect(block?.durationMs).toBe(10);
		if (!block) throw new Error("缺少工具调用");
		const snapshot = {
			...reply,
			blocks: [{ ...block, result: "durable", startedAt: undefined, durationMs: undefined, phases: undefined }],
		};
		const refreshed = reduce(live, { type: "history.loaded", items: [snapshot], revision: 1 });
		expect(refreshed.items.at(-1)).toMatchObject({
			blocks: [{ result: "durable", startedAt: 10, durationMs: 10, phases: [] }],
		});
		const final = reduce(refreshed, {
			type: "history.loaded",
			items: [{ ...snapshot, blocks: [{ ...block, durationMs: 0 }] }],
			revision: 2,
		});
		expect(final.items.at(-1)).toMatchObject({ blocks: [{ durationMs: 0 }] });
	});

	it("冷启动只读历史即可恢复写入耗时；未持久化计时的旧会话不推算", () => {
		const call = { type: "toolCall" as const, id: "write-1", name: "write", arguments: { path: "a" } };
		const history = [
			{ type: "message", entryId: "e1", turnId: "t1", message: assistant([call]) },
			{
				type: "message",
				entryId: "e2",
				turnId: "t1",
				message: { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], timestamp: 1210 },
			},
		] as HistoryEntry[];
		const before = fullHistoryToChat(history)[0];
		if (before.kind !== "agent" || before.blocks[0].type !== "tool_call") throw new Error("缺少写入行");
		expect(projectToolTiming(before.blocks[0]).durationMs).toBeUndefined();
		history.push({
			type: "tool_timing",
			timestamp: new Date(1210).toISOString(),
			toolName: call.name,
			toolCallId: call.id,
			generationStartedAt: 100,
			generationEndedAt: 1100,
			startedAt: 1200,
			durationMs: 10,
			phases: [],
		});
		const after = fullHistoryToChat(history)[0];
		if (after.kind !== "agent" || after.blocks[0].type !== "tool_call") throw new Error("缺少写入行");
		expect(projectToolTiming(after.blocks[0])).toEqual({
			start: 100,
			durationMs: 1110,
			breakdown: { generation: 1000, waiting: 100, execution: 10 },
		});
	});

	it("同轮多次请求中，参数首片到编辑结束连续计时；晚到的调用 ID 不产生第二行", () => {
		const call = { type: "toolCall" as const, id: "edit-1", name: "edit", arguments: { path: "a" } };
		const partial = assistant([call]);
		const generating = reduce(
			freshFeed(),
			events(
				turnStarted("t1", 1),
				modelRequest("t1", 0, 2),
				assistantEvent(
					"t1",
					0,
					{ type: "toolcall_start", contentIndex: 0, partial: assistant([{ ...call, id: "" }]) },
					1000,
				),
			),
		);
		expect(generating.items.at(-1)).toMatchObject({ activeModelCall: 0, blocks: [{ generationStartedAt: 1000 }] });
		const finished = reduce(
			generating,
			events(
				assistantEvent("t1", 0, { type: "toolcall_end", contentIndex: 0, toolCall: call, partial }, 11000),
				assistantEvent("t1", 0, { type: "done", reason: "toolUse", message: partial }, 11001),
				{
					...base(11500),
					type: "tool.start",
					channel: "runtime",
					source: "tool",
					toolCallId: call.id,
					toolName: "edit",
					args: call.arguments,
					startedAt: 11500,
				},
				{
					...base(11550),
					type: "tool.end",
					channel: "runtime",
					source: "tool",
					toolCallId: call.id,
					toolName: "edit",
					startedAt: 11500,
					durationMs: 50,
					phases: [],
					result: { content: [] },
					isError: false,
				},
			),
		);
		const reply = finished.items.at(-1);
		if (reply?.kind !== "agent" || reply.blocks[0]?.type !== "tool_call") throw new Error("缺少编辑行");
		expect(reply.activeModelCall).toBeUndefined();
		expect(reply.blocks).toHaveLength(1);
		const block = reply.blocks[0];
		expect(projectToolTiming(block)).toEqual({
			start: 1000,
			durationMs: 10550,
			breakdown: { generation: 10000, waiting: 500, execution: 50 },
		});
		expect(projectToolTiming({ ...block, generationEndedAt: undefined })).toEqual({ start: 1000, durationMs: 10550 });
		expect(projectToolTiming({ ...block, toolName: "read" }).durationMs).toBe(50);
		expect(projectToolTiming({ ...block, generationEndedAt: 15000 }).durationMs).toBe(50);
		const next = reduce(finished, events(modelRequest("t1", 1, 12000)));
		expect(next.items.at(-1)).toMatchObject({ activeModelCall: 1, modelRequestStartedAt: 2 });
		const cancelled = reduce(next, events(turnEnded("conversation.turn.cancelled", "t1", 12001)));
		expect(cancelled.items.at(-1)).toMatchObject({ phase: "aborted", activeModelCall: undefined });
	});

	it("keeps interleaved thinking, text and tool events in wire order", () => {
		const partial = assistant([
			{ type: "thinking", thinking: "r" },
			{ type: "text", text: "a" },
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
		]);
		const state = reduce(
			freshFeed(),
			events(
				turnStarted("t1", 1),
				assistantEvent("t1", 0, { type: "thinking_delta", contentIndex: 0, delta: "r", partial }, 2),
				assistantEvent("t1", 0, { type: "text_delta", contentIndex: 1, delta: "a", partial }, 3),
				assistantEvent("t1", 0, { type: "toolcall_start", contentIndex: 2, partial }, 4),
				assistantEvent("t1", 0, { type: "text_delta", contentIndex: 1, delta: "b", partial }, 5),
			),
		);

		expect(visible(state.items)).toEqual([
			{
				id: "assistant:t1:0",
				kind: "agent",
				phase: "streaming",
				blocks: ["thinking:r", "text:a", "tool_call:call-1:pending", "text:b"],
			},
		]);
	});

	it("keeps events of two Turns delivered interleaved on their own messages", () => {
		const state = reduce(
			freshFeed(),
			events(
				turnStarted("ta", 1),
				userAppended("ta", "ua", "A?", 2),
				turnStarted("tb", 3),
				userAppended("tb", "ub", "B?", 4),
				textDelta("ta", 0, "A", 5),
				textDelta("tb", 0, "B", 6),
			),
		);

		expect(state.items.find((item) => item.id === "assistant:ta:1")).toMatchObject({ text: "A" });
		expect(state.items.find((item) => item.id === "assistant:tb:1")).toMatchObject({ text: "B" });
	});

	it("settles a cancelled Turn once however often the cancellation is reported", () => {
		const cancelled = reduce(
			freshFeed(),
			events(turnStarted("t1", 1_000), turnEnded("conversation.turn.cancelled", "t1", 3_000)),
		);
		const again = reduce(cancelled, events(turnEnded("conversation.turn.cancelled", "t1", 9_000)));

		expect(again).toBe(cancelled);
		expect(cancelled.items[0]).toMatchObject({ phase: "aborted", endedAt: 3_000, durationSeconds: 2 });
	});

	it("closes the previous segment when a steering message joins the running Turn", () => {
		const state = reduce(
			freshFeed(),
			events(
				turnStarted("t1", 10),
				userAppended("t1", "u1", "go", 11),
				textDelta("t1", 0, "working", 12),
				userAppended("t1", "u2", "also this", 20),
				textDelta("t1", 1, "sure", 21),
				turnEnded("conversation.turn.completed", "t1", 30),
			),
		);

		expect(visible(state.items)).toEqual([
			{ id: "u1", kind: "user", text: "go" },
			{ id: "assistant:t1:1", kind: "agent", phase: "completed", blocks: ["text:working"] },
			{ id: "u2", kind: "user", text: "also this" },
			{ id: "assistant:t1:2", kind: "agent", phase: "completed", blocks: ["text:sure"] },
		]);
		expect(state.items[1]).toMatchObject({ endedAt: 20 });
		expect(state.items[3]).toMatchObject({ endedAt: 30 });
	});

	it("takes the model a Turn actually used from history and otherwise keeps the one selected at send", () => {
		const sent = reduce(
			freshFeed(),
			{ type: "user.sent", message: { ...optimisticUser("u1", "hi"), model: { provider: "openai", id: "gpt" } } },
			{ type: "user.sent", message: { ...optimisticUser("u2", "hi"), model: { provider: "openai", id: "gpt" } } },
		);
		const history = [
			{ ...createConversationUserMessage({ id: "u1", text: "hi" }), model: { provider: "deepseek", id: "chat" } },
			createConversationUserMessage({ id: "u2", text: "hi" }),
		];

		const state = reduce(sent, { type: "history.loaded", items: history, revision: 1 });
		expect(state.items[0]).toMatchObject({ model: { provider: "deepseek", id: "chat" } });
		expect(state.items[1]).toMatchObject({ model: { provider: "openai", id: "gpt" } });
	});

	it("keeps item objects when a history snapshot changes nothing", () => {
		const history = fullHistoryToChat([
			{
				type: "message",
				entryId: "e1",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "hi", timestamp: 1 },
			},
			{ type: "message", entryId: "e2", turnId: "t1", message: assistant([{ type: "text", text: "a" }], "stop") },
		] as HistoryEntry[]);
		const shown = reduce(freshFeed(), { type: "history.loaded", items: history, revision: 1 });
		// A second, independently mapped copy of the same history (preview, then Runtime).
		const again = reduce(shown, {
			type: "history.loaded",
			items: fullHistoryToChat([
				{
					type: "message",
					entryId: "e1",
					messageId: "u1",
					turnId: "t1",
					message: { role: "user", content: "hi", timestamp: 1 },
				},
				{ type: "message", entryId: "e2", turnId: "t1", message: assistant([{ type: "text", text: "a" }], "stop") },
			] as HistoryEntry[]),
			revision: 2,
		});

		expect(again.items).toBe(shown.items);
	});

	it("keeps a newly started Turn when history of the previous Turn arrives", () => {
		const live = reduce(
			freshFeed(),
			events(
				turnStarted("t1", 1),
				userAppended("t1", "u1", "one", 2),
				textDelta("t1", 0, "first", 3),
				turnEnded("conversation.turn.completed", "t1", 4),
			),
			{ type: "user.sent", message: optimisticUser("u2", "two") },
			events(turnStarted("t2", 5), userAppended("t2", "u2", "two", 6), textDelta("t2", 0, "sec", 7)),
		);
		const previousTurnOnly = fullHistoryToChat([
			{
				type: "message",
				entryId: "e1",
				messageId: "u1",
				turnId: "t1",
				message: { role: "user", content: "one", timestamp: 2 },
			},
			{
				type: "message",
				entryId: "e2",
				turnId: "t1",
				message: assistant([{ type: "text", text: "first" }], "stop"),
			},
		] as HistoryEntry[]);

		const state = reduce(live, { type: "history.loaded", items: previousTurnOnly, revision: 1 });
		expect(visible(state.items)).toEqual(visible(live.items));
		expect(state.items[0]).toMatchObject({ entryId: "e1" });
	});

	it("keeps the live Turn identity when a history record predates Turn identity", () => {
		const live = reduce(freshFeed(), events(turnStarted("t1", 1), userAppended("t1", "u1", "go", 2)));
		const legacyRecord = fullHistoryToChat([
			{ type: "message", entryId: "u1", message: { role: "user", content: "go", timestamp: 2 } },
		] as HistoryEntry[]);

		const state = reduce(
			live,
			{ type: "history.loaded", items: legacyRecord, revision: 1 },
			events(textDelta("t1", 0, "reply", 3)),
		);
		expect(visible(state.items)).toEqual([
			{ id: "u1", kind: "user", text: "go" },
			{ id: "assistant:t1:1", kind: "agent", phase: "streaming", blocks: ["text:reply"] },
		]);
	});

	it("keeps the editor snapshot of a visible send once history confirms it", () => {
		const segments = [{ kind: "text" as const, text: "hi" }];
		const sent = reduce(freshFeed(), {
			type: "user.sent",
			message: { ...optimisticUser("u1", "hi"), inputSegments: segments },
		});
		const state = reduce(sent, {
			type: "history.loaded",
			items: [createConversationUserMessage({ id: "u1", entryId: "e1", text: "hi" })],
			revision: 1,
		});

		expect(state.items[0]).toMatchObject({ entryId: "e1", deliveryPhase: "completed", inputSegments: segments });
		expect(conversationFeedOutbox(state).visible).toEqual([]);
	});

	describe("automatic context compaction", () => {
		const userEntry = {
			type: "message",
			entryId: "e1",
			messageId: "u1",
			turnId: "t1",
			message: { role: "user", content: "go", timestamp: 11 },
		};
		const firstReply = {
			type: "message",
			entryId: "e2",
			turnId: "t1",
			message: assistant([{ type: "text", text: "first" }]),
		};
		const compactionEntry = {
			type: "compaction",
			entryId: "c1",
			summary: "earlier work",
			tokensBefore: 120_000,
			turnId: "t1",
			timestamp: new Date(20).toISOString(),
		};

		it("keeps the running reply at the tail when history with a mid-Turn compaction arrives", () => {
			const live = reduce(
				freshFeed(),
				events(
					turnStarted("t1", 10),
					userAppended("t1", "u1", "go", 11),
					textDelta("t1", 0, "first", 12),
					compactionStart(20),
					compactionEnd(21),
				),
			);
			const state = reduce(live, {
				type: "history.loaded",
				items: fullHistoryToChat([userEntry, firstReply, compactionEntry] as HistoryEntry[]),
				revision: 1,
			});

			expect(visible(state.items)).toEqual([
				{ id: "u1", kind: "user", text: "go" },
				{
					id: "assistant:t1:1",
					kind: "agent",
					phase: "streaming",
					blocks: ["text:first", "compaction:success"],
				},
			]);
			const reply = state.items.at(-1);
			expect(reply?.kind === "agent" && reply.blocks[1]).toMatchObject({
				summary: "earlier work",
				tokensBefore: 120_000,
			});
		});

		it("shows compaction as a running step of the reply until it ends", () => {
			const running = reduce(
				freshFeed(),
				events(turnStarted("t1", 10), userAppended("t1", "u1", "go", 11), textDelta("t1", 0, "first", 12)),
				events(compactionStart(20)),
			);
			expect(visible(running.items).at(-1)).toMatchObject({ blocks: ["text:first", "compaction:running"] });

			const done = reduce(running, events(compactionEnd(21), textDelta("t1", 1, "second", 22)));
			expect(visible(done.items).at(-1)).toMatchObject({
				blocks: ["text:first", "compaction:success", "text:second"],
			});

			const failed = reduce(running, events(compactionEnd(21, { success: false })));
			expect(visible(failed.items).at(-1)).toMatchObject({ blocks: ["text:first", "compaction:error"] });

			const cancelled = reduce(running, events(compactionEnd(21, { success: false, cancelled: true })));
			expect(visible(cancelled.items).at(-1)).toMatchObject({ blocks: ["text:first"] });
		});

		it("opens the reply with Turn-start compaction, below the user message", () => {
			const state = reduce(
				freshFeed(),
				{ type: "user.sent", message: optimisticUser("u1", "go") },
				{ type: "turn.pending", startedAt: 9 },
				events(
					turnStarted("t1", 10),
					compactionStart(11),
					compactionEnd(12),
					userAppended("t1", "u1", "go", 13),
					textDelta("t1", 0, "answer", 14),
				),
			);

			expect(visible(state.items)).toEqual([
				{ id: "u1", kind: "user", text: "go" },
				{ id: "assistant:t1:1", kind: "agent", phase: "streaming", blocks: ["compaction:success", "text:answer"] },
			]);
		});

		it("leaves manual compaction and compaction outside a Turn to the history boundary", () => {
			const idle = reduce(freshFeed(), events(compactionStart(1, "manual"), compactionEnd(2, { reason: "manual" })));
			expect(idle.items).toEqual([]);

			const betweenTurns = reduce(freshFeed(), events(compactionStart(1), compactionEnd(2)));
			expect(betweenTurns.items).toEqual([]);
		});

		it("rejoining a running Turn shows the compaction step where staying would have shown it", () => {
			const turn = [
				turnStarted("t1", 10),
				userAppended("t1", "u1", "go", 11),
				textDelta("t1", 0, "first", 12),
				compactionStart(20),
				compactionEnd(21),
			];
			const stayed = reduce(
				freshFeed(),
				{ type: "user.sent", message: optimisticUser("u1", "go") },
				events(...turn),
			);
			const rejoined = reduce(
				freshFeed(),
				{
					type: "feed.attached",
					runtimeId: RUNTIME,
					items: fullHistoryToChat([userEntry, firstReply, compactionEntry] as HistoryEntry[]),
					revision: 1,
					runningTurnId: "t1",
				},
				events(...turn),
			);

			expect(visible(rejoined.items)).toEqual(visible(stayed.items));
			expect(rejoined.items.at(-1)?.kind).toBe("agent");
		});
	});

	describe("tool.update streaming output", () => {
		const toolStart = (toolCallId: string, toolName: string, command: string, timestamp: number): SessionEvent => ({
			...base(timestamp),
			channel: "runtime",
			source: "tool",
			type: "tool.start",
			toolCallId,
			toolName,
			args: { command },
			startedAt: timestamp,
		});

		const toolUpdate = (toolCallId: string, toolName: string, text: string, timestamp: number): SessionEvent => ({
			...base(timestamp),
			channel: "runtime",
			source: "tool",
			type: "tool.update",
			toolCallId,
			toolName,
			partialResult: { content: [{ type: "text", text }] },
		});

		const toolEnd = (toolCallId: string, toolName: string, text: string, timestamp: number): SessionEvent => ({
			...base(timestamp),
			channel: "runtime",
			source: "tool",
			type: "tool.end",
			toolCallId,
			toolName,
			isError: false,
			result: { content: [{ type: "text", text }] },
			startedAt: timestamp - 50,
			durationMs: 50,
			phases: [],
		});

		it("updates streamingOutput while pending without touching result, and clears it on tool.end", () => {
			const running = reduce(
				freshFeed(),
				events(
					turnStarted("t1", 10),
					toolStart("c1", "bash", "bun test", 11),
					toolUpdate("c1", "bash", "running test 1...", 12),
					toolUpdate("c1", "bash", "running test 1...\npassed 1", 13),
				),
			);
			const runningAgent = running.items.at(-1);
			expect(runningAgent?.kind).toBe("agent");
			if (runningAgent?.kind !== "agent") return;
			expect(runningAgent.blocks[0]).toMatchObject({
				type: "tool_call",
				toolCallId: "c1",
				status: "pending",
				streamingOutput: "running test 1...\npassed 1",
			});
			expect(
				runningAgent.blocks[0]?.type === "tool_call" ? runningAgent.blocks[0].result : undefined,
			).toBeUndefined();

			const finished = reduce(running, events(toolEnd("c1", "bash", "all 5 tests passed", 20)));
			const finishedAgent = finished.items.at(-1);
			expect(finishedAgent?.kind).toBe("agent");
			if (finishedAgent?.kind !== "agent") return;
			expect(finishedAgent.blocks[0]).toMatchObject({
				type: "tool_call",
				toolCallId: "c1",
				status: "success",
				result: "all 5 tests passed",
				streamingOutput: undefined,
			});
		});

		it("preserves received streamingOutput when the running turn is cancelled before tool.end", () => {
			const cancelled = reduce(
				freshFeed(),
				events(
					turnStarted("t1", 10),
					toolStart("c2", "bash", "long-cmd", 11),
					toolUpdate("c2", "bash", "partial log before cancel", 12),
					turnEnded("conversation.turn.cancelled", "t1", 15),
				),
			);
			const agent = cancelled.items.at(-1);
			expect(agent?.kind).toBe("agent");
			if (agent?.kind !== "agent") return;
			expect(agent.blocks[0]).toMatchObject({
				type: "tool_call",
				toolCallId: "c2",
				status: "cancelled",
				result: "partial log before cancel",
				streamingOutput: undefined,
			});
		});

		it("tracks streamingAnsiOutput during tool.update and settles it into uiDetails.ansiOutput on end or cancel", () => {
			const ansiLive = "\u001b[46m RUN \u001b[49m suite";
			const ansiFinal = "\u001b[32m✓ passed\u001b[39m";
			const running = reduce(
				freshFeed(),
				events(turnStarted("t1", 10), toolStart("c3", "bash", "vitest", 11), {
					...base(12),
					channel: "runtime",
					source: "tool",
					type: "tool.update",
					toolCallId: "c3",
					toolName: "bash",
					partialResult: { content: [{ type: "text", text: " RUN  suite" }], details: { ansiOutput: ansiLive } },
				}),
			);
			const runningAgent = running.items.at(-1);
			if (runningAgent?.kind !== "agent") throw new Error("expected agent");
			expect(runningAgent.blocks[0]).toMatchObject({
				streamingOutput: " RUN  suite",
				streamingAnsiOutput: ansiLive,
			});

			const finished = reduce(
				running,
				events({
					...base(14),
					channel: "runtime",
					source: "tool",
					type: "tool.end",
					toolCallId: "c3",
					toolName: "bash",
					isError: false,
					result: { content: [{ type: "text", text: "✓ passed" }], details: { ansiOutput: ansiFinal } },
					startedAt: 11,
					durationMs: 3,
					phases: [],
				}),
			);
			const finishedAgent = finished.items.at(-1);
			if (finishedAgent?.kind !== "agent") throw new Error("expected agent");
			expect(finishedAgent.blocks[0]).toMatchObject({
				result: "✓ passed",
				streamingOutput: undefined,
				streamingAnsiOutput: undefined,
				uiDetails: { ansiOutput: ansiFinal },
			});

			const cancelled = reduce(running, events(turnEnded("conversation.turn.cancelled", "t1", 15)));
			const cancelledAgent = cancelled.items.at(-1);
			if (cancelledAgent?.kind !== "agent") throw new Error("expected agent");
			expect(cancelledAgent.blocks[0]).toMatchObject({
				status: "cancelled",
				result: " RUN  suite",
				streamingAnsiOutput: undefined,
				uiDetails: { ansiOutput: ansiLive },
			});
		});
	});

	it("shows one error card when history and the live feed classify the same failure differently", () => {
		const reply = (error: Record<string, unknown>) =>
			({
				id: "assistant:t1:0",
				kind: "agent",
				phase: "failed",
				text: "",
				blocks: [{ type: "error", id: "assistant:t1:0:error:0", text: "Service Unavailable", ...error }],
			}) as unknown as ChatConversationItem;
		const live = {
			...freshFeed(),
			items: [reply({ turnId: "t1", kind: "server", details: { origin: "provider", statusCode: 503 } })],
		};

		const state = reduce(live, { type: "history.loaded", items: [reply({ kind: "unknown" })], revision: 1 });

		const agent = state.items[0] as Extract<ChatConversationItem, { readonly kind: "agent" }>;
		expect(agent.blocks).toEqual([expect.objectContaining({ type: "error", kind: "server" })]);
	});

	describe("automatic retry of a failed Turn", () => {
		const failure = {
			code: "AI_TRANSPORT_FAILED",
			message: "Connection error.",
			retryable: true,
			origin: "provider" as const,
		};

		const failedAttempt = (turnId: string, at: number): SessionEvent[] => [
			turnStarted(turnId, at),
			modelRequest(turnId, 0, at + 1),
			assistantEvent(
				turnId,
				0,
				{ type: "error", reason: "error", error: { ...assistant([], "error"), errorMessage: failure.message } },
				at + 2,
			),
			{
				...base(at + 3),
				channel: "runtime",
				source: "runtime-core",
				type: "conversation.turn.failed",
				turnId,
				error: failure,
			},
		];
		const retryStart = (attempt: number, at: number): SessionEvent =>
			({
				...base(at),
				channel: "runtime",
				source: "agent",
				type: "retry.start",
				attempt,
				maxAttempts: 3,
				delayMs: 2_000,
				errorMessage: failure.message,
			}) as SessionEvent;
		const retryEnd = (success: boolean, attempt: number, at: number): SessionEvent =>
			({ ...base(at), channel: "runtime", source: "agent", type: "retry.end", success, attempt }) as SessionEvent;

		const userEntry = {
			type: "message",
			entryId: "e-u1",
			messageId: "u1",
			turnId: "t1",
			message: { role: "user", content: "hi", timestamp: 1 },
		};
		const timing = (at: number) => ({
			type: "assistant_turn_timing",
			timing: { startedAt: at, endedAt: at + 3, durationMs: 3 },
			timestamp: new Date(at + 3).toISOString(),
		});
		const failedRecords = (turnId: string, at: number) => [
			{
				type: "message",
				entryId: `e-${turnId}`,
				turnId,
				message: { ...assistant([], "error"), errorMessage: failure.message },
			},
			{ type: "error", entryId: `e-${turnId}-error`, turnId, ...failure, timestamp: new Date(at + 3).toISOString() },
			timing(at),
		];
		const history = (...records: unknown[]) => fullHistoryToChat([userEntry, ...records] as HistoryEntry[]);

		function transcript(items: readonly ChatConversationItem[]) {
			return items.map((item) =>
				item.kind === "agent"
					? {
							id: item.id,
							blocks: item.blocks.map((block) =>
								block.type === "error" ? { error: block.text, attempts: block.attempts } : block.type,
							),
							text: item.text,
							durationSeconds: item.durationSeconds,
						}
					: { id: item.id },
			);
		}

		it("shows a Turn whose retries all failed as one reply with one error carrying the final attempt count", () => {
			let live = reduce(
				freshFeed(),
				{ type: "user.sent", message: optimisticUser("u1", "hi") },
				events(turnStarted("t1", 10), userAppended("t1", "u1", "hi", 10), ...failedAttempt("t1", 10).slice(1)),
			);
			const records: unknown[] = [];
			["t1", "t2", "t3", "t4"].forEach((turnId, index) => {
				const at = 10 + index * 10;
				if (index > 0) live = reduce(live, events(...failedAttempt(turnId, at)));
				records.push(...failedRecords(turnId, at));
				const settle = index < 3 ? retryStart(index + 1, at + 4) : retryEnd(false, 3, at + 4);
				live = reduce(live, events(settle), {
					type: "history.loaded",
					items: history(...records),
					revision: index + 1,
				});
				expect(live.items.filter((item) => item.kind === "agent")).toHaveLength(1);
			});
			live = reduce(
				live,
				events({
					...base(50),
					channel: "runtime",
					source: "runtime-core",
					type: "error",
					turnId: "t4",
					retryAttempts: 3,
					error: failure,
				} as SessionEvent),
			);

			expect(transcript(live.items)).toEqual([
				{ id: "u1" },
				{
					id: "assistant:t4:0",
					blocks: [{ error: "Connection error.", attempts: 3 }],
					text: "Connection error.",
					durationSeconds: 0.033,
				},
			]);
			expect(transcript(history(...records))).toEqual(transcript(live.items));
		});

		it("leaves no error behind when a retry succeeds", () => {
			let live = reduce(
				freshFeed(),
				{ type: "user.sent", message: optimisticUser("u1", "hi") },
				events(turnStarted("t1", 10), userAppended("t1", "u1", "hi", 10), ...failedAttempt("t1", 10).slice(1)),
				events(retryStart(1, 14)),
				{ type: "history.loaded", items: history(...failedRecords("t1", 10)), revision: 1 },
			);
			live = reduce(
				live,
				events(
					turnStarted("t2", 20),
					modelRequest("t2", 0, 21),
					textDelta("t2", 0, "hello", 22),
					assistantEvent(
						"t2",
						0,
						{ type: "done", reason: "stop", message: assistant([{ type: "text", text: "hello" }], "stop") },
						23,
					),
					turnEnded("conversation.turn.completed", "t2", 23),
					retryEnd(true, 1, 24),
				),
			);
			const records = [
				...failedRecords("t1", 10),
				{
					type: "message",
					entryId: "e-t2",
					turnId: "t2",
					message: assistant([{ type: "text", text: "hello" }], "stop"),
				},
				timing(20),
			];
			live = reduce(live, { type: "history.loaded", items: history(...records), revision: 2 });

			expect(transcript(live.items)).toEqual([
				{ id: "u1" },
				{ id: "assistant:t2:0", blocks: ["text"], text: "hello", durationSeconds: 0.013 },
			]);
			expect(transcript(history(...records))).toEqual(transcript(live.items));
		});

		function replyRow(state: ConversationFeedState) {
			const replies = state.items.filter((item) => item.kind === "agent");
			expect(replies).toHaveLength(1);
			const reply = replies[0] as Extract<ChatConversationItem, { readonly kind: "agent" }>;
			return {
				key: conversationItemRenderKey(reply),
				phase: reply.phase,
				errors: reply.blocks.filter((block) => block.type === "error").length,
			};
		}

		it("keeps the reply in progress between attempts instead of flashing each failure", () => {
			let live = reduce(
				freshFeed(),
				{ type: "user.sent", message: optimisticUser("u1", "hi") },
				events(turnStarted("t1", 10), userAppended("t1", "u1", "hi", 10)),
			);
			const key = replyRow(live).key;
			const seen: ReturnType<typeof replyRow>[] = [];
			const records: unknown[] = [];
			["t1", "t2", "t3"].forEach((turnId, index) => {
				const at = 10 + index * 10;
				const attempt = failedAttempt(turnId, at);
				records.push(...failedRecords(turnId, at));
				live = reduce(live, events(...(index === 0 ? attempt.slice(1) : attempt), retryStart(index + 1, at + 4)));
				seen.push(replyRow(live));
				live = reduce(live, { type: "history.loaded", items: history(...records), revision: index + 1 });
				seen.push(replyRow(live));
			});

			expect(new Set(seen.map((row) => JSON.stringify(row)))).toEqual(
				new Set([JSON.stringify({ key, phase: "streaming", errors: 0 })]),
			);
		});

		it("shows the failure once a retry is cancelled while it waits", () => {
			const state = reduce(
				freshFeed(),
				{ type: "user.sent", message: optimisticUser("u1", "hi") },
				events(turnStarted("t1", 10), userAppended("t1", "u1", "hi", 10), ...failedAttempt("t1", 10).slice(1)),
				events(retryStart(1, 14), retryEnd(false, 1, 15)),
			);

			expect(replyRow(state)).toMatchObject({ phase: "failed" });
		});

		it("keeps the next prompt on its own reply after a retry is cancelled while it waits", () => {
			const state = reduce(
				freshFeed(),
				{ type: "user.sent", message: optimisticUser("u1", "hi") },
				events(turnStarted("t1", 10), userAppended("t1", "u1", "hi", 10), ...failedAttempt("t1", 10).slice(1)),
				events(retryStart(1, 14), retryEnd(false, 1, 15), {
					...base(15),
					channel: "runtime",
					source: "runtime-core",
					type: "error",
					turnId: "t1",
					retryAttempts: 1,
					error: failure,
				} as SessionEvent),
				{ type: "user.sent", message: optimisticUser("u2", "again") },
				events(turnStarted("t2", 20), userAppended("t2", "u2", "again", 20), textDelta("t2", 0, "hello", 21)),
			);

			expect(transcript(state.items)).toEqual([
				{ id: "u1" },
				{
					id: "assistant:t1:1",
					blocks: [{ error: "Connection error.", attempts: 1 }],
					text: "Connection error.",
					durationSeconds: 0.003,
				},
				{ id: "u2" },
				{ id: "assistant:t2:1", blocks: ["text"], text: "hello", durationSeconds: undefined },
			]);
		});
	});
});
