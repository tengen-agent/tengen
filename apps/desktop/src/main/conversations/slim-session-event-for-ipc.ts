import { type AssistantMessage, type AssistantMessageEvent, createAssistantMessage } from "@tengen/ai";
import type { SessionEvent } from "@tengen/runtime-core";

/**
 * Shared stub for renderer IPC. `text_delta` / `thinking_delta` consumers only
 * read `delta`; structured-clone of the growing `partial` is the hot-path cost.
 */
export const SLIM_ASSISTANT_PARTIAL: AssistantMessage = Object.freeze(
	createAssistantMessage({ api: "openai-completions", provider: "tengen-ipc", model: "slim" }, { timestamp: 0 }),
);

type ToolCallStreamEvent = Extract<
	AssistantMessageEvent,
	{ type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }
>;

/**
 * Renderer tool-call consumers read only `partial.content[contentIndex]`. Keeping the
 * whole partial would re-clone every earlier text and thinking block on each argument
 * delta, so the slim copy is a sparse array holding just that one block.
 */
function slimToolCallPartial(event: ToolCallStreamEvent): AssistantMessage {
	const content: AssistantMessage["content"] = new Array(event.contentIndex + 1);
	const block = event.partial.content[event.contentIndex];
	if (block) content[event.contentIndex] = block;
	return { ...SLIM_ASSISTANT_PARTIAL, content };
}

/**
 * Drops the growing `partial` from streaming assistant events sent to a renderer, keeping
 * only what renderer reducers read. Used by chat sessions and Team member streams alike.
 */
export function slimAssistantEventForIpc<T extends AssistantMessageEvent>(event: T): T {
	if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
		if (event.partial.provider === SLIM_ASSISTANT_PARTIAL.provider) return event;
		return { ...event, partial: slimToolCallPartial(event) };
	}
	if (event.type === "text_delta" || event.type === "thinking_delta") {
		if (event.partial === SLIM_ASSISTANT_PARTIAL) return event;
		return { ...event, partial: SLIM_ASSISTANT_PARTIAL };
	}
	return event;
}

const MAX_TOOL_UPDATE_TEXT_CHARS = 16_384;
const MAX_TOOL_UPDATE_ANSI_CHARS = 24_576;

function extractToolUpdateText(partialResult: unknown): string | null {
	if (typeof partialResult === "string") return partialResult;
	if (!partialResult || typeof partialResult !== "object") return null;
	const content = (partialResult as { content?: unknown }).content;
	if (!Array.isArray(content)) return null;
	const parts: string[] = [];
	for (const item of content) {
		if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
			const text = (item as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

function extractToolUpdateAnsiOutput(partialResult: unknown): string | undefined {
	if (!partialResult || typeof partialResult !== "object") return undefined;
	const details = (partialResult as { details?: unknown }).details;
	if (!details || typeof details !== "object") return undefined;
	const ansiOutput = (details as { ansiOutput?: unknown }).ansiOutput;
	return typeof ansiOutput === "string" && ansiOutput.length > 0 ? ansiOutput : undefined;
}

function capAnsiTail(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const cutIndex = value.length - maxChars;
	const tail = value.slice(cutIndex);
	const lookbehindStart = Math.max(0, cutIndex - 64);
	const prefix = value.slice(lookbehindStart, cutIndex);
	const lastEsc = prefix.lastIndexOf("\u001b");
	if (lastEsc === -1) return tail;
	const between = prefix.slice(lastEsc + 1);
	if (between.includes("m")) return tail;
	if (between === "") return tail.replace(/^\[[0-9;:]*m/, "");
	if (/^\[[0-9;:]*$/.test(between)) return tail.replace(/^[0-9;:]*m/, "");
	return tail;
}

function slimToolUpdatePartial(partialResult: unknown): unknown {
	const text = extractToolUpdateText(partialResult);
	if (text === null) return partialResult;
	const truncated =
		text.length > MAX_TOOL_UPDATE_TEXT_CHARS ? text.slice(text.length - MAX_TOOL_UPDATE_TEXT_CHARS) : text;
	if (typeof partialResult === "string") return truncated;
	const ansiOutput = extractToolUpdateAnsiOutput(partialResult);
	return {
		content: [{ type: "text", text: truncated }],
		...(ansiOutput !== undefined
			? { details: { ansiOutput: capAnsiTail(ansiOutput, MAX_TOOL_UPDATE_ANSI_CHARS) } }
			: {}),
	};
}

export function slimSessionEventForIpc(event: SessionEvent): SessionEvent {
	if (event.channel === "assistant") return slimAssistantEventForIpc(event);
	if (event.type === "tool.update") {
		const slimPartial = slimToolUpdatePartial(event.partialResult);
		if (slimPartial === event.partialResult) return event;
		return { ...event, partialResult: slimPartial };
	}
	return event;
}
