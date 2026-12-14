import type { ToolCallBlock } from "@shared/store/atoms";

/** 执行器的 durationMs 与 phases 始终以 startedAt 为基准，仅文件写入行显示端到端耗时。 */
export function projectToolTiming(block: ToolCallBlock) {
	const { startedAt, generationStartedAt: start, generationEndedAt: end } = block;
	const durationMs = block.uiDetails?.codemode?.durationMs ?? block.durationMs;
	const fileChange = block.toolName === "write" || block.toolName === "edit";
	const validStart = fileChange && start !== undefined && Number.isFinite(start) && start >= 0;
	if (block.status === "pending") {
		return {
			start: validStart && (startedAt === undefined || start <= startedAt) ? start : startedAt,
			durationMs: undefined,
		};
	}
	if (
		!validStart ||
		startedAt === undefined ||
		start > startedAt ||
		durationMs === undefined ||
		!Number.isFinite(startedAt) ||
		!Number.isFinite(durationMs) ||
		durationMs < 0 ||
		(end !== undefined && !(start <= end && end <= startedAt))
	) {
		return { start: startedAt, durationMs };
	}
	const total = startedAt - start + durationMs;
	// 一些 Provider 只返回首片和完整消息；总时间仍可信，但参数生成和等待不能拆开。
	if (end === undefined) return { start, durationMs: total };
	return {
		start,
		durationMs: total,
		breakdown: { generation: end - start, waiting: startedAt - end, execution: durationMs },
	};
}
