import type { TSchema } from "@sinclair/typebox";
import { type AssistantMessage, type EventStream, type ToolResultMessage, validateToolArguments } from "@tengen/ai";
import {
	DEFAULT_MAX_PARALLEL_TOOL_CALLS,
	partitionToolCallWaves,
	runWaveWithConcurrency,
} from "../shared/tool-batch-scheduler.js";
import type { AgentObservation } from "../telemetry.js";
import { AgentToolExecutionError } from "../tool-execution-error.js";
import type { AgentEvent, AgentLoopConfig, AgentMessage, AgentTool, AgentToolResult, ToolPhase } from "../types.js";
import { objectKeys, textFromToolResult, toolCallInput, traceAttributes } from "./telemetry.js";

type AssistantToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

export async function executeToolCalls(
	tools: AgentTool<TSchema, unknown>[] | undefined,
	messages: readonly AgentMessage[],
	assistantMessage: AssistantMessage,
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	getSteeringMessages?: AgentLoopConfig["getSteeringMessages"],
	traceParent?: AgentObservation,
	tracing?: AgentLoopConfig["tracing"],
	maxParallelToolCalls?: number,
): Promise<{ toolResults: ToolResultMessage[]; steeringMessages?: AgentMessage[] }> {
	const toolCalls = assistantMessage.content.filter(
		(content): content is AssistantToolCall => content.type === "toolCall",
	);
	const toolByName = buildFirstMatchToolMap(tools);
	const waves = partitionToolCallWaves(
		toolCalls,
		(call) => toolByName.get(call.name)?.supportsParallelToolCalls === true,
	);
	const maxConcurrency = maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS;
	const results: ToolResultMessage[] = [];
	let steeringMessages: AgentMessage[] | undefined;
	let processedCount = 0;

	for (const wave of waves) {
		const waveResults =
			wave.mode === "parallel" && wave.calls.length > 1 && maxConcurrency > 1
				? await runWaveWithConcurrency(wave.calls, maxConcurrency, (toolCall) =>
						executeSingleToolCall(toolCall, toolByName, messages, signal, stream, traceParent, tracing),
					)
				: [await executeSingleToolCall(wave.calls[0], toolByName, messages, signal, stream, traceParent, tracing)];

		// 波次内 tool_execution_end 按真实完成顺序实时发射，而 message 事件严格按模型原始 toolCall 顺序提交。
		for (const toolResultMessage of waveResults) {
			results.push(toolResultMessage);
			stream.push({ type: "message_start", message: toolResultMessage });
			stream.push({ type: "message_end", message: toolResultMessage });
		}
		processedCount += wave.calls.length;

		if (getSteeringMessages) {
			const steering = await getSteeringMessages();
			if (steering.length > 0) {
				steeringMessages = steering;
				for (const skipped of toolCalls.slice(processedCount)) {
					results.push(skipToolCall(skipped, stream, traceParent, tracing));
				}
				break;
			}
		}
	}

	return { toolResults: results, steeringMessages };
}

function buildFirstMatchToolMap(
	tools: readonly AgentTool<TSchema, unknown>[] | undefined,
): ReadonlyMap<string, AgentTool<TSchema, unknown>> {
	const map = new Map<string, AgentTool<TSchema, unknown>>();
	if (!tools) return map;
	for (const tool of tools) {
		if (!map.has(tool.name)) map.set(tool.name, tool);
	}
	return map;
}

async function executeSingleToolCall(
	toolCall: AssistantToolCall,
	toolByName: ReadonlyMap<string, AgentTool<TSchema, unknown>>,
	messages: readonly AgentMessage[],
	signal: AbortSignal | undefined,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	traceParent: AgentObservation | undefined,
	tracing: AgentLoopConfig["tracing"],
): Promise<ToolResultMessage> {
	const tool = toolByName.get(toolCall.name);
	const startedAt = Date.now();
	const phases: ToolPhase[] = [];
	const toolObservation = traceParent?.startObservation(
		`tool.${toolCall.name}`,
		{
			...traceAttributes(tracing),
			input: toolCallInput(tool, toolCall, tracing?.captureContent === true),
			metadata: {
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				argumentKeys: objectKeys(toolCall.arguments),
				toolExists: tool !== undefined,
			},
		},
		{ type: "tool" },
	);

	stream.push({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
		startedAt,
	});

	let result: AgentToolResult<unknown>;
	let isError = false;
	try {
		if (!tool) throw new Error(`Tool ${toolCall.name} not found`);
		const validatedArgs = validateToolArguments(tool, toolCall);
		result = await tool.execute(
			toolCall.id,
			validatedArgs,
			signal,
			(partialResult) => {
				stream.push({
					type: "tool_execution_update",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					args: toolCall.arguments,
					partialResult,
				});
			},
			{
				phase: (label) => {
					const atMs = Date.now() - startedAt;
					phases.push({ label, atMs });
					stream.push({
						type: "tool_execution_phase",
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						label,
						atMs,
					});
				},
				messages: [...messages],
			},
		);
		isError = result.isError === true;
	} catch (error) {
		result = {
			content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
			details: extractThrownLoopToolErrorDetails(error),
		};
		isError = true;
	}

	const durationMs = Date.now() - startedAt;
	stream.push({
		type: "tool_execution_end",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		result,
		isError,
		startedAt,
		durationMs,
		phases,
	});
	toolObservation?.end({
		output: tracing?.captureContent ? result : undefined,
		level: isError ? "ERROR" : "DEFAULT",
		statusMessage: isError ? textFromToolResult(result) : undefined,
		metadata: { isError, durationMs, phaseCount: phases.length, phases },
	});

	return {
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: result.content,
		details: result.details,
		isError,
		timestamp: Date.now(),
	};
}

function skipToolCall(
	toolCall: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
	stream: EventStream<AgentEvent, AgentMessage[]>,
	traceParent?: AgentObservation,
	tracing?: AgentLoopConfig["tracing"],
): ToolResultMessage {
	const result: AgentToolResult<unknown> = {
		content: [{ type: "text", text: "Skipped due to queued user message." }],
		details: {},
	};
	const startedAt = Date.now();
	const toolObservation = traceParent?.startObservation(
		`tool.${toolCall.name}`,
		{
			...traceAttributes(tracing),
			input: toolCallInput(undefined, toolCall, tracing?.captureContent === true),
			metadata: { toolCallId: toolCall.id, toolName: toolCall.name, skipped: true },
		},
		{ type: "tool" },
	);
	stream.push({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
		startedAt,
	});
	stream.push({
		type: "tool_execution_end",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		result,
		isError: true,
		startedAt,
		durationMs: 0,
		phases: [],
	});
	toolObservation?.end({
		output: tracing?.captureContent ? result : undefined,
		level: "WARNING",
		statusMessage: "Skipped due to queued user message.",
		metadata: { isError: true, durationMs: 0, skipped: true },
	});

	const toolResultMessage: ToolResultMessage = {
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: result.content,
		details: {},
		isError: true,
		timestamp: Date.now(),
	};
	stream.push({ type: "message_start", message: toolResultMessage });
	stream.push({ type: "message_end", message: toolResultMessage });
	return toolResultMessage;
}

function extractThrownLoopToolErrorDetails(error: unknown): unknown {
	if (error instanceof AgentToolExecutionError) return error.details;
	if (error instanceof Error && "details" in error) {
		const details = (error as { details?: unknown }).details;
		if (details !== null && typeof details === "object" && !Array.isArray(details)) return details;
	}
	return {};
}
