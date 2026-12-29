import type { AssistantMessage, Message } from "@tengen/ai";
import type { RuntimeActiveSession } from "@tengen/runtime-core";
import type { SessionContextRecord } from "@tengen/runtime-core/kernel";
import type { SubagentChildHandle, SubagentPromptOutcome, SubagentUsageSnapshot } from "@tengen/runtime-subagents";
import {
	CODING_AGENT_TODO_READ,
	readCodingAgentTodoObservation,
} from "../../features/todo/todo-session-extension-contract.js";

export interface CodingAgentSubagentChildHandleOptions {
	readonly session: RuntimeActiveSession;
	readonly sessionFile?: string;
	readonly tryInject?: (message: string) => Promise<boolean>;
	appendContext(records: readonly SessionContextRecord[]): void;
	deliverContext(records: readonly SessionContextRecord[]): Promise<void>;
	disposeComposition(): Promise<void>;
	onTodoItemsChanged?(items: readonly { readonly status: string }[]): void;
}

/** 将 Coding Agent Session 收窄为通用协调器所需的 Child Handle。 */
export function createCodingAgentSubagentChildHandle(
	options: CodingAgentSubagentChildHandleOptions,
): SubagentChildHandle {
	const hasTodoRead = options.session.hasExtension?.(CODING_AGENT_TODO_READ) === true;
	const unsubscribeTodo =
		hasTodoRead && options.onTodoItemsChanged
			? options.session.subscribe((event) => {
					const items = readCodingAgentTodoObservation(event);
					if (items) options.onTodoItemsChanged?.(items);
				})
			: undefined;
	if (hasTodoRead && options.onTodoItemsChanged) {
		options.onTodoItemsChanged(options.session.invokeExtensionSync?.(CODING_AGENT_TODO_READ, undefined) ?? []);
	}
	let disposed = false;
	let start = 0;
	return {
		sessionId: options.session.sessionId,
		sessionFile: options.sessionFile,
		tryInject: options.tryInject,
		prompt: async (text): Promise<SubagentPromptOutcome> => {
			start = options.session.readMessages().length;
			const outcome = await options.session.prompt({ text });
			if (outcome && typeof outcome === "object" && "status" in outcome) {
				if (outcome.status === "failed") {
					return { status: "failed", error: "error" in outcome ? outcome.error : undefined };
				}
				if (outcome.status === "cancelled" || outcome.status === "queued") return { status: outcome.status };
			}
			return { status: "completed" };
		},
		retry: async (): Promise<SubagentPromptOutcome> => {
			if (!options.session.retryWithOutcome) throw new Error("NOT_RESUMABLE: missing retry receipt");
			start = options.session.readMessages().length;
			const outcome = await options.session.retryWithOutcome();
			if (outcome.status === "failed") return { status: "failed", error: outcome.error };
			if (outcome.status === "completed" || outcome.status === "cancelled") return { status: outcome.status };
			throw new Error(`Unexpected subagent retry outcome: ${outcome.status}`);
		},
		sendMessage: async (text) => {
			options.appendContext([contextRecord("subagent-message", text)]);
		},
		followUp: async (text) => {
			await options.deliverContext([contextRecord("subagent-followup", text)]);
		},
		abort: () => options.session.abort("Subagent interrupted"),
		waitForIdle: () => waitForIdle(options.session),
		isStreaming: () => options.session.readState().isStreaming,
		getLastAssistantText: () => lastAssistantText(options.session.readMessages().slice(start)),
		readUsage: () => aggregateUsage(options.session.readMessages()),
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			unsubscribeTodo?.();
			try {
				await options.session.dispose();
			} finally {
				await options.disposeComposition();
			}
		},
		subscribe: (listener) =>
			options.session.subscribe((event) => {
				if (event.type === "retry.start") return listener({ type: event.type, attempt: event.attempt });
				if (event.type === "retry.end") return listener({ type: event.type });
				if (event.type !== "session.lifecycle") return;
				if (event.phase === "agent_start") listener({ type: "agent_start" });
				if (event.phase === "agent_end" || event.phase === "aborted") {
					listener({ type: "agent_end" });
				}
			}),
	};
}

function contextRecord(type: string, text: string): SessionContextRecord {
	return {
		type,
		content: [{ type: "text", text }],
		modelVisible: true,
		display: false,
	};
}

async function waitForIdle(session: RuntimeActiveSession): Promise<void> {
	if (!session.readState().isStreaming) return;
	await new Promise<void>((resolve) => {
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "session.lifecycle") return;
			if (event.phase !== "agent_end" && event.phase !== "aborted") return;
			unsubscribe();
			resolve();
		});
	});
}

function lastAssistantText(messages: readonly Message[]): string | undefined {
	const message = [...messages].reverse().find((candidate) => candidate.role === "assistant");
	if (
		!message ||
		message.role !== "assistant" ||
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		message.stopReason === "toolUse"
	)
		return undefined;
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
}

function aggregateUsage(messages: readonly Message[]): SubagentUsageSnapshot {
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		costTotal: 0,
	};
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const assistant = message as AssistantMessage;
		usage.input += assistant.usage.input;
		usage.output += assistant.usage.output;
		usage.cacheRead += assistant.usage.cacheRead;
		usage.cacheWrite += assistant.usage.cacheWrite;
		usage.costTotal += assistant.usage.cost.total;
	}
	return usage;
}
