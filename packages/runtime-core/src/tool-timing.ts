import type { ToolPhase } from "@tengen/agent-core";
import type { ToolGenerationTiming } from "./contracts.js";

export const TOOL_TIMING_TYPE = "tengen.tool_timing";

export interface ToolResultTiming extends ToolGenerationTiming {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly startedAt: number;
	readonly durationMs: number;
	readonly phases: readonly ToolPhase[];
}

function isMilliseconds(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 隐藏记录的 metadata 是开放数据。只恢复与父工具结果匹配的字段，不把未知内容带回宿主。 */
export function parseToolTiming(value: unknown, result: unknown): ToolResultTiming | undefined {
	if (!isRecord(value) || !isRecord(result) || result.role !== "toolResult") return;
	const { toolCallId, toolName, startedAt, durationMs, phases, generationStartedAt, generationEndedAt } = value;
	if (
		typeof toolCallId !== "string" ||
		toolCallId !== result.toolCallId ||
		typeof toolName !== "string" ||
		toolName !== result.toolName ||
		!isMilliseconds(startedAt) ||
		!isMilliseconds(durationMs) ||
		!Array.isArray(phases)
	)
		return;

	const parsedPhases: ToolPhase[] = [];
	for (const phase of phases) {
		if (!isRecord(phase) || typeof phase.label !== "string" || !isMilliseconds(phase.atMs)) return;
		if (phase.atMs > durationMs || phase.atMs < (parsedPhases.at(-1)?.atMs ?? 0)) return;
		parsedPhases.push({ label: phase.label, atMs: phase.atMs });
	}
	const execution = { toolCallId, toolName, startedAt, durationMs, phases: parsedPhases };
	// 旧记录或系统时钟回拨时，缺少可信生成区间不应抹掉执行耗时。
	if (!isMilliseconds(generationStartedAt) || generationStartedAt > startedAt) return execution;
	if (generationEndedAt === undefined) return { ...execution, generationStartedAt };
	if (!isMilliseconds(generationEndedAt) || generationEndedAt < generationStartedAt || generationEndedAt > startedAt) {
		return execution;
	}
	return { ...execution, generationStartedAt, generationEndedAt };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
