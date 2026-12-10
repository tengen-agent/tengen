import type { ToolCallBlock, ToolCallDiffStats } from "@shared/store/atoms";
import type { ToolCallDiffStatsProps } from "@tengen-agent/theme-ui/chat/ToolCallBlockView";
import { diffLines } from "diff";
import type { TFunction } from "i18next";
import { parseDiff } from "./parse-diff";

export interface ToolDiffDisplay extends ToolCallDiffStats {
	readonly estimated: boolean;
}

const MAX_PREVIEW_CHARS = 32_768;
const MAX_PREVIEW_EDITS = 32;

// 工具行、过程标题和子过程标题共享同一个 block 快照；同一份参数只计算一次。
const previewCache = new WeakMap<ToolCallBlock, ToolDiffDisplay | null>();
const resultCache = new WeakMap<ToolCallBlock, ToolDiffDisplay | null>();

function countTextLines(text: string): number {
	if (text.length === 0) return 0;
	const lines = text.split(/\r\n|\n|\r/);
	return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

function nonZeroStats(additions: number, deletions: number, estimated: boolean): ToolDiffDisplay | null {
	return additions > 0 || deletions > 0 ? { additions, deletions, estimated } : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function estimateEdit(args: Record<string, unknown>): ToolDiffDisplay | null {
	const edits: readonly unknown[] = Array.isArray(args.edits) ? args.edits : [args];
	if (edits.length > MAX_PREVIEW_EDITS) return null;
	let remainingChars = MAX_PREVIEW_CHARS;
	let additions = 0;
	let deletions = 0;

	for (const edit of edits) {
		if (!isRecord(edit) || typeof edit.oldText !== "string" || typeof edit.newText !== "string") continue;
		if (edit.oldText.length === 0) continue;
		remainingChars -= edit.oldText.length + edit.newText.length;
		if (remainingChars < 0) return null;

		// JSON 中暂时为空的替换可能只是刚开始生成，不把它当成删除提案。
		if (edit.newText.length === 0) continue;
		if (typeof edit.oldEndText === "string") {
			// 首尾锚点不能推出实际删除范围，也不能判断新文本中哪些行是上下文。
			additions += countTextLines(edit.newText);
			continue;
		}
		const parts = diffLines(edit.oldText, edit.newText, { maxEditLength: 256, ignoreNewlineAtEof: true });
		if (!parts) return null;
		for (const part of parts) {
			if (part.added) additions += part.count;
			if (part.removed) deletions += part.count;
		}
	}
	return nonZeroStats(additions, deletions, true);
}

function estimatePendingDiff(block: ToolCallBlock): ToolDiffDisplay | null {
	if (block.toolName === "edit") return estimateEdit(block.args);
	if (block.toolName === "write" && typeof block.args.content === "string") {
		if (block.args.content.length > MAX_PREVIEW_CHARS) return null;
		return nonZeroStats(countTextLines(block.args.content), 0, true);
	}
	return null;
}

function readResultDiff(block: ToolCallBlock): ToolDiffDisplay | null {
	const explicit = block.uiDetails?.diffStats;
	if (explicit) return nonZeroStats(explicit.additions, explicit.deletions, false);
	const diff = block.uiDetails?.diff;
	if (typeof diff === "string" && diff.length > 0) {
		const { stats } = parseDiff(diff);
		return nonZeroStats(stats.added, stats.removed, false);
	}
	if (block.toolName === "write" && typeof block.args.content === "string") {
		return nonZeroStats(countTextLines(block.args.content), 0, true);
	}
	return null;
}

/** 预估只用于当前执行过程；终态以工具结果为准，旧 write 缺少结果统计时才降级。 */
export function getToolCallDiffStats(block: ToolCallBlock, live = false): ToolDiffDisplay | null {
	if (block.isError === true) return null;
	if (block.status === "pending" && live) {
		const cached = previewCache.get(block);
		if (cached !== undefined) return cached;
		const preview = estimatePendingDiff(block);
		previewCache.set(block, preview);
		return preview;
	}
	if (block.status !== "success") return null;
	const cached = resultCache.get(block);
	if (cached !== undefined) return cached;
	const result = readResultDiff(block);
	resultCache.set(block, result);
	return result;
}

export function diffStatsViewProps(
	stats: ToolDiffDisplay | null | undefined,
	t: TFunction<"chat">,
	kind: "tool" | "process",
	animate: boolean,
): ToolCallDiffStatsProps | undefined {
	if (!stats) return undefined;
	const counts = [stats.additions > 0 ? `+${stats.additions}` : "", stats.deletions > 0 ? `−${stats.deletions}` : ""]
		.filter(Boolean)
		.join(" ");
	const scope = kind === "tool" ? "toolCall" : "messageList.processSummary";
	const label = t(`${scope}.${stats.estimated ? "estimatedDiffCounts" : "diffCounts"}`, { counts });
	return { ...stats, label, animate };
}
