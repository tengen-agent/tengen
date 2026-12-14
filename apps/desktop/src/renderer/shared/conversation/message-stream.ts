import type { AssistantMessage, AssistantMessageEvent } from "@tengen/ai";
import type { ConversationAgentMessageEvent } from "@tengen/runtime-core/conversation";
import type { ContentBlock, ToolCallBlock } from "./content-blocks";
import { createConversationAgentMessage } from "./message-factories";
import type { ConversationAgentMessageViewModel } from "./types";

export interface ConversationMessageEventState {
	readonly conversationId: string;
	readonly sequence: number;
	readonly message: ConversationAgentMessageViewModel;
}

/** Convert only still-running tool calls to a terminal state. */
export function settlePendingToolCalls(
	message: ConversationAgentMessageViewModel,
	status: "success" | "error" | "cancelled",
): ConversationAgentMessageViewModel {
	return {
		...message,
		blocks: message.blocks.map((block) =>
			block.type === "tool_call" && block.status === "pending"
				? {
						...block,
						status,
						result: block.result ?? block.streamingOutput,
						...(block.streamingAnsiOutput && !block.uiDetails?.ansiOutput
							? { uiDetails: { ...block.uiDetails, ansiOutput: block.streamingAnsiOutput } }
							: {}),
						streamingOutput: undefined,
						streamingAnsiOutput: undefined,
						argumentStreamIndex: undefined,
						currentPhase: undefined,
					}
				: block,
		),
	};
}

export function abortConversationAgentMessage(
	message: ConversationAgentMessageViewModel,
	endedAt: number,
): ConversationAgentMessageViewModel {
	return {
		...settlePendingToolCalls(message, "cancelled"),
		phase: "aborted",
		endedAt,
		...(message.startedAt === undefined ? {} : { durationSeconds: Math.max(0, endedAt - message.startedAt) / 1000 }),
	};
}

/** Applies an identity-scoped protocol event without assuming a Chat or Team owner. */
export function reduceConversationMessageEvent(
	state: ConversationMessageEventState | undefined,
	envelope: ConversationAgentMessageEvent,
): ConversationMessageEventState {
	if (state && (state.conversationId !== envelope.conversationId || state.message.id !== envelope.messageId)) {
		throw new Error("Conversation message event does not match its reduction state");
	}
	if (state && envelope.sequence <= state.sequence) return state;

	const message =
		state?.message ??
		createConversationAgentMessage({
			id: envelope.messageId,
			entryId: envelope.messageId,
			turnId: envelope.turnId,
			authorId: envelope.author.id,
			phase: "streaming",
			text: "",
			blocks: [],
			timestamp: envelope.timestamp,
			startedAt: envelope.timestamp,
		});
	const next = projectAssistantEvent(message, envelope.event, envelope.messageId, envelope.timestamp);
	return { conversationId: envelope.conversationId, sequence: envelope.sequence, message: next };
}

function projectAssistantEvent(
	message: ConversationAgentMessageViewModel,
	event: AssistantMessageEvent,
	messageId: string,
	timestamp: number,
): ConversationAgentMessageViewModel {
	if (event.type === "text_delta") return appendText(message, event.delta, messageId, event);
	if (event.type === "thinking_delta") return appendThinking(message, event.delta, messageId, event);
	if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
		return mergeToolCall(message, event, messageId, timestamp);
	}
	if (event.type === "text_end" && !hasCompletedInterleavedBlock(message.blocks, "text", event.content, event)) {
		if (message.blocks.at(-1)?.type !== "text") return appendText(message, event.content, messageId);
	}
	if (
		event.type === "thinking_end" &&
		!hasCompletedInterleavedBlock(message.blocks, "thinking", event.content, event)
	) {
		if (message.blocks.at(-1)?.type !== "thinking") return appendThinking(message, event.content, messageId);
	}
	if (event.type === "done" || event.type === "error") {
		return mergeTerminalMessage(
			message,
			event.type === "done" ? event.message : event.error,
			messageId,
			event.type === "done" ? "completed" : event.reason === "aborted" ? "aborted" : "failed",
		);
	}
	return message;
}

/**
 * 同一次模型响应内不同 content_block 交错推送 delta 时，通过 partial.content[contentIndex]
 * 精确定位已打开的同类块并原地追加，避免把同一个思考/正文块撕裂成多段碎片。
 */
function findInterleavedBlockIndex(
	blocks: readonly ContentBlock[],
	type: "text" | "thinking",
	delta: string,
	event?: Extract<AssistantMessageEvent, { type: "text_delta" | "thinking_delta" }>,
): number {
	if (!event) return -1;
	const part = event.partial.content[event.contentIndex];
	const fullText =
		type === "text" && part?.type === "text"
			? part.text
			: type === "thinking" && part?.type === "thinking"
				? part.thinking
				: null;
	if (!fullText || fullText.length <= delta.length || !fullText.endsWith(delta)) return -1;
	const expectedPrefix = fullText.slice(0, fullText.length - delta.length);
	for (let index = blocks.length - 1; index >= 0; index -= 1) {
		const candidate = blocks[index];
		if (candidate?.type === type && candidate.text === expectedPrefix) return index;
	}
	return -1;
}

/** 交错流式下，若更早的思考/正文块已随 delta 写完且后面已出现同次响应的块，跳过重复的 *_end 回填。 */
function hasCompletedInterleavedBlock(
	blocks: readonly ContentBlock[],
	type: "text" | "thinking",
	content: string,
	event: Extract<AssistantMessageEvent, { type: "text_end" | "thinking_end" }>,
): boolean {
	if (content.length === 0) return false;
	const laterParts = event.partial.content.slice(event.contentIndex + 1);
	if (laterParts.length === 0) return false;
	const hasLaterRenderedBlock = laterParts.some(
		(part) =>
			(part.type === "toolCall" && blocks.some((b) => b.type === "tool_call" && b.toolCallId === part.id)) ||
			(part.type === "text" &&
				part.text.length > 0 &&
				blocks.some((b) => b.type === "text" && b.text === part.text)) ||
			(part.type === "thinking" &&
				part.thinking.length > 0 &&
				blocks.some((b) => b.type === "thinking" && b.text === part.thinking)),
	);
	if (!hasLaterRenderedBlock) return false;
	return blocks.some((block) => block.type === type && block.text === content);
}

function appendText(
	message: ConversationAgentMessageViewModel,
	delta: string,
	messageId: string,
	event?: Extract<AssistantMessageEvent, { type: "text_delta" }>,
): ConversationAgentMessageViewModel {
	if (delta.length === 0) return message;
	const blocks = [...message.blocks];
	const last = blocks.at(-1);
	if (last?.type === "text") {
		blocks[blocks.length - 1] = { ...last, text: `${last.text}${delta}` };
		return { ...message, phase: "streaming", text: `${message.text ?? ""}${delta}`, blocks };
	}
	const existingIndex = findInterleavedBlockIndex(blocks, "text", delta, event);
	if (existingIndex >= 0) {
		const target = blocks[existingIndex] as Extract<ContentBlock, { type: "text" }>;
		blocks[existingIndex] = { ...target, text: `${target.text}${delta}` };
		const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
		return { ...message, phase: "streaming", text, blocks };
	}
	blocks.push({ type: "text", id: `${messageId}:text:${blocks.length}`, text: delta });
	return { ...message, phase: "streaming", text: `${message.text ?? ""}${delta}`, blocks };
}

function appendThinking(
	message: ConversationAgentMessageViewModel,
	delta: string,
	messageId: string,
	event?: Extract<AssistantMessageEvent, { type: "thinking_delta" }>,
): ConversationAgentMessageViewModel {
	if (delta.length === 0) return message;
	const blocks = [...message.blocks];
	const last = blocks.at(-1);
	if (last?.type === "thinking") {
		blocks[blocks.length - 1] = { ...last, text: `${last.text}${delta}` };
	} else {
		const existingIndex = findInterleavedBlockIndex(blocks, "thinking", delta, event);
		if (existingIndex >= 0) {
			const target = blocks[existingIndex] as Extract<ContentBlock, { type: "thinking" }>;
			blocks[existingIndex] = { ...target, text: `${target.text}${delta}` };
		} else {
			blocks.push({ type: "thinking", id: `${messageId}:thinking:${blocks.length}`, text: delta });
		}
	}
	return { ...message, phase: "streaming", blocks };
}

function mergeToolCall(
	message: ConversationAgentMessageViewModel,
	event: Extract<AssistantMessageEvent, { type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }>,
	messageId: string,
	timestamp?: number,
): ConversationAgentMessageViewModel {
	const part = event.type === "toolcall_end" ? event.toolCall : event.partial.content[event.contentIndex];
	if (part?.type !== "toolCall") return message;
	const args = isRecord(part.arguments) ? part.arguments : {};
	const blocks = [...message.blocks];
	const index = blocks.findIndex(
		(block) =>
			block.type === "tool_call" &&
			((part.id && block.toolCallId === part.id) ||
				(block.argumentStreamIndex === event.contentIndex &&
					(!part.id || block.toolCallId.startsWith(`${messageId}:tool:`)))),
	);
	// 终态消息也会合成 toolcall_end；不能把它当成真实生成边界。
	const generating = event.type !== "toolcall_end";
	const argumentStreamIndex = generating ? event.contentIndex : undefined;
	if (index >= 0) {
		const current = blocks[index] as ToolCallBlock;
		blocks[index] = {
			...current,
			toolCallId: part.id || current.toolCallId,
			toolName: part.name || current.toolName,
			argumentStreamIndex,
			generationStartedAt: current.generationStartedAt ?? (generating ? timestamp : undefined),
			generationEndedAt: current.generationEndedAt ?? (generating ? undefined : timestamp),
			args: Object.keys(args).length > 0 ? args : current.args,
		};
	} else {
		blocks.push({
			type: "tool_call",
			toolCallId: part.id || `${messageId}:tool:${blocks.length}`,
			argumentStreamIndex,
			generationStartedAt: generating ? timestamp : undefined,
			toolName: part.name,
			args,
			status: "pending",
		});
	}
	return { ...message, phase: "streaming", blocks };
}

function mergeTerminalMessage(
	message: ConversationAgentMessageViewModel,
	terminal: AssistantMessage,
	messageId: string,
	phase: "completed" | "failed" | "aborted",
): ConversationAgentMessageViewModel {
	let next = message;
	// Compaction steps are not model output: a reply that only shows them still takes the terminal content.
	if (next.blocks.every((block) => block.type === "compaction")) {
		const blocks = projectAssistantMessageBlocks(terminal, messageId, phase === "aborted" ? "cancelled" : "pending");
		next = {
			...next,
			text: blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
			blocks: [...next.blocks, ...blocks],
		};
	} else {
		let lastToolIndex = -1;
		for (let index = 0; index < terminal.content.length; index += 1) {
			const part = terminal.content[index];
			if (part?.type !== "toolCall") continue;
			lastToolIndex = index;
			next = mergeToolCall(
				next,
				{ type: "toolcall_end", contentIndex: index, toolCall: part, partial: terminal },
				messageId,
			);
		}
		next = backfillTrailingTerminalParts(next, terminal.content.slice(lastToolIndex + 1), messageId);
	}
	if (phase === "aborted") {
		next = settlePendingToolCalls(next, "cancelled");
	}
	// A call that stops to run tools is followed by another call in the same message:
	// it contributes usage but does not end the message or its visible duration.
	if (phase === "completed" && terminal.stopReason === "toolUse") {
		return { ...next, phase: "streaming", usages: [...(next.usages ?? []), terminal.usage] };
	}
	const endedAt = terminal.timestamp;
	return {
		...next,
		phase,
		usages: [...(next.usages ?? []), terminal.usage],
		endedAt,
		...(next.startedAt === undefined ? {} : { durationSeconds: Math.max(0, (endedAt - next.startedAt) / 1_000) }),
	};
}

/** Projects provider-neutral Assistant content into the shared Renderer block contract. */
export function projectAssistantMessageBlocks(
	message: AssistantMessage,
	messageId: string,
	toolStatus: ToolCallBlock["status"] = "pending",
): ContentBlock[] {
	return message.content.flatMap((part, index): ContentBlock[] => {
		if (part.type === "text") return [{ type: "text", id: `${messageId}:text:${index}`, text: part.text }];
		if (part.type === "thinking") {
			return [{ type: "thinking", id: `${messageId}:thinking:${index}`, text: part.thinking }];
		}
		if (part.type === "toolCall") {
			return [
				{
					type: "tool_call",
					toolCallId: part.id,
					toolName: part.name,
					args: isRecord(part.arguments) ? part.arguments : {},
					status: toolStatus,
				},
			];
		}
		return [];
	});
}

function backfillTrailingTerminalParts(
	message: ConversationAgentMessageViewModel,
	parts: AssistantMessage["content"],
	messageId: string,
): ConversationAgentMessageViewModel {
	const expected: Array<{ readonly type: "text" | "thinking"; text: string }> = [];
	for (const part of parts) {
		if (part.type !== "text" && part.type !== "thinking") continue;
		const content = part.type === "text" ? part.text : part.thinking;
		if (content.length === 0) continue;
		const previous = expected.at(-1);
		if (previous?.type === part.type) previous.text += content;
		else expected.push({ type: part.type, text: content });
	}
	if (expected.length === 0) return message;

	const maxMatch = Math.min(expected.length, message.blocks.length);
	let matched = 0;
	for (let count = maxMatch; count > 0; count -= 1) {
		let allMatch = true;
		for (let offset = 0; offset < count; offset += 1) {
			const actual = message.blocks[message.blocks.length - count + offset];
			const target = expected[offset];
			if (actual?.type !== target.type) {
				allMatch = false;
				break;
			}
			const matches = offset === 0 ? actual.text.endsWith(target.text) : actual.text === target.text;
			if (!matches) {
				allMatch = false;
				break;
			}
		}
		if (allMatch) {
			matched = count;
			break;
		}
	}

	let next = message;
	for (const item of expected.slice(matched)) {
		next = item.type === "text" ? appendText(next, item.text, messageId) : appendThinking(next, item.text, messageId);
	}
	return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
