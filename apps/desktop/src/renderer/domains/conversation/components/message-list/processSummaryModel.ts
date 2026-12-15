import { CODEMODE_TOOL } from "@shared/conversation/codemode-details";
import type { ContentBlock, ToolCallBlock } from "@shared/store/atoms";
import type {
	AssistantMessageFoldChip,
	AssistantMessageFoldMetric,
} from "@tengen-agent/theme-ui/chat/AssistantMessageView";
import type { TFunction } from "i18next";
import { getToolCallDiffStats, type ToolDiffDisplay } from "../blocks/tool-views/shared/tool-diff-stats";
import { isSubagentDispatchBlock, PROGRESS_TOOL_NAME } from "./messageBlockModel";

function parseMcpServerName(toolName: string): string | null {
	const match = toolName.match(/^mcp_([^_]+)_(.+)$/);
	return match ? match[1] : null;
}

export type ToolCategory = "skill" | "mcp" | "shell" | "codemode" | "read" | "write" | "search" | "other";

const READ_TOOLS = new Set([
	"read",
	"extract_text_from_img",
	"extract_text_from_pdf",
	"render_pdf_page",
	"kb_filter_by_tags",
	"kb_list_available_tags",
]);

const SEARCH_TOOLS = new Set(["grep", "glob", "find", "ls", "dir_tree", "tree", "tool_search"]);

const WRITE_TOOLS = new Set(["write", "edit", "kb_write_page", "doc_to_pdf", "html_to_pdf"]);

const SHELL_TOOLS = new Set(["bash", "shell"]);

export function classifyToolName(toolName: string): ToolCategory {
	if (toolName === "invoke_skill") return "skill";
	if (parseMcpServerName(toolName) !== null) return "mcp";
	if (toolName === CODEMODE_TOOL) return "codemode";
	if (SHELL_TOOLS.has(toolName)) return "shell";
	if (READ_TOOLS.has(toolName)) return "read";
	if (SEARCH_TOOLS.has(toolName)) return "search";
	if (WRITE_TOOLS.has(toolName)) return "write";
	return "other";
}

/** 只读探索类工具：在「关键工具优先」模式下自动聚合成轻量操作条，不抢占主视线。 */
export function isReadOnlyExplorationTool(toolName: string): boolean {
	const category = classifyToolName(toolName);
	return category === "read" || category === "search";
}

export function extractSkillName(block: ToolCallBlock): string | null {
	if (block.toolName !== "invoke_skill") return null;
	const rawName = block.args.name;
	if (typeof rawName === "string" && rawName.trim().length > 0) return rawName.trim();
	return null;
}

export interface ProcessSummaryStats {
	readonly toolCount: number;
	readonly shellCount: number;
	readonly codemodeCount: number;
	readonly subagentDispatchCount: number;
	readonly thinkingCount: number;
	readonly errorCount: number;
	readonly diff: ToolDiffDisplay | null;
	readonly skills: readonly string[];
	readonly mcpServers: readonly string[];
	readonly categories: readonly ToolCategory[];
}

export function summarizeProcessBlocks(
	blocks: readonly ContentBlock[],
	options: { readonly showThinking?: boolean; readonly liveDiff?: boolean } = {},
): ProcessSummaryStats {
	const showThinking = options.showThinking ?? true;
	let toolCount = 0;
	let shellCount = 0;
	let codemodeCount = 0;
	let subagentDispatchCount = 0;
	let thinkingCount = 0;
	let errorCount = 0;
	const skillSet = new Set<string>();
	const mcpServerSet = new Set<string>();
	const categorySet = new Set<ToolCategory>();
	const fileCalls = new Map<string, ToolCallBlock>();

	for (const block of blocks) {
		if (block.type === "thinking") {
			if (showThinking && block.text.trim().length > 0) {
				thinkingCount += 1;
			}
			continue;
		}
		if (block.type !== "tool_call") continue;
		if (block.toolName === PROGRESS_TOOL_NAME) continue;

		toolCount += 1;
		const category = classifyToolName(block.toolName);
		categorySet.add(category);
		if (block.toolName === "edit" || block.toolName === "write") fileCalls.set(block.toolCallId, block);

		if (isSubagentDispatchBlock(block)) {
			subagentDispatchCount += 1;
		} else if (category === "shell") {
			shellCount += 1;
		} else if (category === "codemode") {
			codemodeCount += 1;
		} else if (category === "skill") {
			const skillName = extractSkillName(block);
			if (skillName) skillSet.add(skillName);
		} else if (category === "mcp") {
			const server = parseMcpServerName(block.toolName);
			if (server) mcpServerSet.add(server);
		}

		if (block.status === "error" || block.isError === true) {
			errorCount += 1;
		}
	}

	let additions = 0;
	let deletions = 0;
	let estimated = false;
	for (const call of fileCalls.values()) {
		const diff = getToolCallDiffStats(call, options.liveDiff);
		if (!diff) continue;
		additions += diff.additions;
		deletions += diff.deletions;
		estimated ||= diff.estimated;
	}
	return {
		toolCount,
		shellCount,
		codemodeCount,
		subagentDispatchCount,
		thinkingCount,
		errorCount,
		diff: additions > 0 || deletions > 0 ? { additions, deletions, estimated } : null,
		skills: Array.from(skillSet),
		mcpServers: Array.from(mcpServerSet),
		categories: Array.from(categorySet),
	};
}

export interface ProcessSummaryLabels {
	readonly toolCount: (count: number) => string;
	readonly shellCount: (count: number) => string;
	readonly codemodeCount: (count: number) => string;
	readonly subagentDispatchCount: (count: number) => string;
	readonly hasThinking: string;
	readonly errorCount: (count: number) => string;
	readonly skillChip: (name: string) => string;
	readonly mcpChip: (server: string) => string;
	readonly moreChip: (count: number) => string;
}

export function getProcessSummaryLabels(t: TFunction<"chat">): ProcessSummaryLabels {
	return {
		toolCount: (count) => t("messageList.processSummary.toolCount", { count }),
		shellCount: (count) => t("messageList.processSummary.shellCount", { count }),
		codemodeCount: (count) => t("messageList.processSummary.codemodeCount", { count }),
		subagentDispatchCount: (count) => t("messageList.processSummary.subagentDispatchCount", { count }),
		hasThinking: t("messageList.processSummary.hasThinking"),
		errorCount: (count) => t("messageList.processSummary.errorCount", { count }),
		skillChip: (name) => t("messageList.processSummary.skillChip", { name }),
		mcpChip: (server) => t("messageList.processSummary.mcpChip", { server }),
		moreChip: (count) => t("messageList.processSummary.moreChip", { count }),
	};
}

const MAX_SUMMARY_CHIPS = 3;

export function buildProcessSummaryView(
	stats: ProcessSummaryStats,
	labels: ProcessSummaryLabels,
	durationLabel?: string | null,
): {
	readonly metrics: readonly AssistantMessageFoldMetric[];
	readonly summaryParts: readonly string[];
	readonly chips: readonly AssistantMessageFoldChip[];
	readonly hasError: boolean;
} {
	// 只计外层调用：脚本内的查询、批量派发的多个子任务都不另算。
	const regularToolCount = Math.max(
		0,
		stats.toolCount - stats.shellCount - stats.codemodeCount - stats.subagentDispatchCount,
	);
	const metrics: AssistantMessageFoldMetric[] = [];
	const summaryParts: string[] = [];

	if (durationLabel) {
		summaryParts.push(durationLabel);
		metrics.push({
			kind: "duration",
			icon: "icon-[solar--clock-circle-linear]",
			value: durationLabel,
			label: durationLabel,
		});
	}
	if (regularToolCount > 0) {
		const label = labels.toolCount(regularToolCount);
		summaryParts.push(label);
		metrics.push({
			kind: "tool",
			icon: "icon-[solar--wrench-linear]",
			value: String(regularToolCount),
			label,
		});
	}
	if (stats.shellCount > 0) {
		const label = labels.shellCount(stats.shellCount);
		summaryParts.push(label);
		metrics.push({
			kind: "shell",
			icon: "icon-[solar--programming-linear]",
			value: String(stats.shellCount),
			label,
		});
	}
	if (stats.codemodeCount > 0) {
		const label = labels.codemodeCount(stats.codemodeCount);
		summaryParts.push(label);
		metrics.push({
			kind: "codemode",
			icon: "icon-[solar--code-linear]",
			value: String(stats.codemodeCount),
			label,
		});
	}
	if (stats.subagentDispatchCount > 0) {
		const label = labels.subagentDispatchCount(stats.subagentDispatchCount);
		summaryParts.push(label);
		metrics.push({
			kind: "subagent",
			icon: "icon-[solar--users-group-rounded-linear]",
			value: String(stats.subagentDispatchCount),
			label,
		});
	}
	if (stats.thinkingCount > 0) {
		summaryParts.push(labels.hasThinking);
		metrics.push({
			kind: "thinking",
			icon: "icon-[solar--lightbulb-bolt-linear]",
			value: String(stats.thinkingCount),
			label: labels.hasThinking,
		});
	}

	const allChips: AssistantMessageFoldChip[] = [];
	if (stats.errorCount > 0) {
		allChips.push({ kind: "error", label: labels.errorCount(stats.errorCount) });
	}
	for (const skill of stats.skills) {
		allChips.push({ kind: "skill", label: labels.skillChip(skill) });
	}
	for (const server of stats.mcpServers) {
		allChips.push({ kind: "mcp", label: labels.mcpChip(server) });
	}

	const chips: AssistantMessageFoldChip[] =
		allChips.length <= MAX_SUMMARY_CHIPS
			? allChips
			: [
					...allChips.slice(0, MAX_SUMMARY_CHIPS - 1),
					{ kind: "more", label: labels.moreChip(allChips.length - (MAX_SUMMARY_CHIPS - 1)) },
				];

	return {
		metrics,
		summaryParts,
		chips,
		hasError: stats.errorCount > 0,
	};
}

export interface GroupActionLabels {
	readonly search: string;
	readonly read: string;
	readonly write: string;
	readonly shell: string;
	readonly codemode: string;
	readonly skill: string;
	readonly mcp: string;
	readonly fallback: string;
	readonly joinSeparator: string;
	readonly andConnector: string;
	readonly etcSuffix: string;
}

const CATEGORY_ORDER: readonly Exclude<ToolCategory, "other">[] = [
	"search",
	"read",
	"write",
	"shell",
	"codemode",
	"skill",
	"mcp",
];

/**
 * 为启发式分组生成贴近 PI-Desktop 的语义动作标题：
 * - 1 类：读取文件
 * - 2 类：搜索并读取文件
 * - 3+ 类：搜索、读取文件、执行命令等
 */
export function buildSemanticGroupTitle(categories: readonly ToolCategory[], labels: GroupActionLabels): string {
	const ordered = CATEGORY_ORDER.filter((category) => categories.includes(category)).map(
		(category) => labels[category],
	);
	if (ordered.length === 0) return labels.fallback;
	if (ordered.length === 1) return ordered[0];
	if (ordered.length === 2) return `${ordered[0]}${labels.andConnector}${ordered[1]}`;
	const head = ordered.slice(0, 3).join(labels.joinSeparator);
	return ordered.length > 3 ? `${head}${labels.etcSuffix}` : head;
}
