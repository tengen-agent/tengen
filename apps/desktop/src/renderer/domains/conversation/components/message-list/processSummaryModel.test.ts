import type { ContentBlock, ToolCallBlock } from "@shared/store/atoms";
import { describe, expect, it } from "vitest";
import {
	buildProcessSummaryView,
	buildSemanticGroupTitle,
	classifyToolName,
	isReadOnlyExplorationTool,
	summarizeProcessBlocks,
} from "./processSummaryModel";

let seq = 0;

function tool(
	toolName: string,
	args: Record<string, unknown> = {},
	overrides: Partial<ToolCallBlock> = {},
): ToolCallBlock {
	seq += 1;
	return {
		type: "tool_call",
		toolCallId: `tc-${seq}`,
		toolName,
		args,
		status: "success",
		...overrides,
	};
}

function thinking(text: string): ContentBlock {
	seq += 1;
	return { type: "thinking", id: `th-${seq}`, text };
}

describe("processSummaryModel", () => {
	it("分类工具并区分只读探索类与关键工具", () => {
		expect(classifyToolName("invoke_skill")).toBe("skill");
		expect(classifyToolName("mcp_github_list_prs")).toBe("mcp");
		expect(classifyToolName("bash")).toBe("shell");
		expect(classifyToolName("read")).toBe("read");
		expect(classifyToolName("grep")).toBe("search");
		expect(classifyToolName("edit")).toBe("write");

		expect(isReadOnlyExplorationTool("read")).toBe(true);
		expect(isReadOnlyExplorationTool("grep")).toBe(true);
		expect(isReadOnlyExplorationTool("dir_tree")).toBe(true);
		expect(isReadOnlyExplorationTool("bash")).toBe(false);
		expect(isReadOnlyExplorationTool("edit")).toBe(false);
		expect(isReadOnlyExplorationTool("invoke_skill")).toBe(false);
		expect(isReadOnlyExplorationTool("mcp_github_list_prs")).toBe(false);
	});

	it("聚合工具、命令、思考、去重 Skill/MCP 与异常数，且排除 progress 工具", () => {
		const blocks: ContentBlock[] = [
			tool("progress", { label: "核对入口" }),
			thinking("先检查路由与组件"),
			tool("read", { path: "a.ts" }),
			tool("bash", { command: "ls" }),
			tool("bash", { command: "pwd" }, { status: "error", isError: true }),
			tool("invoke_skill", { name: "pdf" }),
			tool("invoke_skill", { name: "pdf" }),
			tool("mcp_github_list_prs"),
			tool("mcp_github_get_issue"),
			tool("mcp_linear_list_issues"),
		];

		const stats = summarizeProcessBlocks(blocks, { showThinking: true });
		expect(stats.toolCount).toBe(8);
		expect(stats.shellCount).toBe(2);
		expect(stats.thinkingCount).toBe(1);
		expect(stats.errorCount).toBe(1);
		expect(stats.skills).toEqual(["pdf"]);
		expect(stats.mcpServers).toEqual(["github", "linear"]);

		const hiddenThinkingStats = summarizeProcessBlocks(blocks, { showThinking: false });
		expect(hiddenThinkingStats.thinkingCount).toBe(0);
	});

	it("分别统计新旧派发调用，派发失败也计入异常，其他子代理和团队操作仍是普通工具", () => {
		const management = ["capacity", "list_types", "list", "append", "stop", "result"].map((action) =>
			tool("subagent_master", { action }),
		);
		const other = [...management, tool("subagent_master"), tool("team_create"), tool("followup_task")];
		expect(summarizeProcessBlocks(other).subagentDispatchCount).toBe(0);
		const stats = summarizeProcessBlocks([
			...other,
			tool("spawn_agent"),
			tool("dispatch_workflows"),
			tool("subagent_master", { action: "dispatch" }, { status: "error", isError: true }),
		]);
		expect(stats).toMatchObject({ toolCount: other.length + 3, subagentDispatchCount: 3, errorCount: 1 });
	});

	it("命令、脚本和子代理派发独立计数，超过 3 个的能力微徽章折叠为 +N", () => {
		const stats = summarizeProcessBlocks([
			thinking("分析"),
			thinking("复核"),
			tool("bash", { command: "echo hi" }, { status: "error" }),
			tool("bash", { command: "pwd" }),
			tool("codemode"),
			tool("subagent_master", { action: "dispatch", tasks: [{ type: "explorer" }, { type: "tester" }] }),
			tool("invoke_skill", { name: "pdf" }),
			tool("mcp_github_search"),
			tool("mcp_linear_list"),
		]);

		const view = buildProcessSummaryView(
			stats,
			{
				toolCount: (count) => `${count} 个工具`,
				shellCount: (count) => `${count} 条命令`,
				codemodeCount: (count) => `${count} 次脚本`,
				subagentDispatchCount: (count) => `${count} 次子代理派发`,
				hasThinking: "含思考",
				errorCount: (count) => `${count} 项异常`,
				skillChip: (name) => `技能: ${name}`,
				mcpChip: (server) => `MCP: ${server}`,
				moreChip: (count) => `+${count}`,
			},
			"43秒",
		);

		expect(stats.toolCount).toBe(7);
		expect(view.summaryParts).toEqual(["43秒", "3 个工具", "2 条命令", "1 次脚本", "1 次子代理派发", "含思考"]);
		expect(view.metrics).toEqual([
			{ kind: "duration", icon: "icon-[solar--clock-circle-linear]", value: "43秒", label: "43秒" },
			{ kind: "tool", icon: "icon-[solar--wrench-linear]", value: "3", label: "3 个工具" },
			{ kind: "shell", icon: "icon-[solar--programming-linear]", value: "2", label: "2 条命令" },
			{ kind: "codemode", icon: "icon-[solar--code-linear]", value: "1", label: "1 次脚本" },
			{ kind: "subagent", icon: "icon-[solar--users-group-rounded-linear]", value: "1", label: "1 次子代理派发" },
			{ kind: "thinking", icon: "icon-[solar--lightbulb-bolt-linear]", value: "2", label: "含思考" },
		]);
		expect(view.hasError).toBe(true);
		expect(view.chips).toEqual([
			{ kind: "error", label: "1 项异常" },
			{ kind: "skill", label: "技能: pdf" },
			{ kind: "more", label: "+2" },
		]);
	});

	it("累计独立工具调用，不按文件净额抵消，也不重复计算同一调用", () => {
		const finished = tool("edit", { path: "a.ts" }, { uiDetails: { diffStats: { additions: 10, deletions: 0 } } });
		const reversed = tool("edit", { path: "a.ts" }, { uiDetails: { diffStats: { additions: 0, deletions: 10 } } });
		const pending = tool("write", { path: "a.ts", content: "new\n" }, { status: "pending" });
		const read = tool("read", {}, { uiDetails: { diffStats: { additions: 100, deletions: 100 } } });
		expect(summarizeProcessBlocks([finished, finished, reversed, pending, read], { liveDiff: true }).diff).toEqual({
			additions: 11,
			deletions: 10,
			estimated: true,
		});
		expect(summarizeProcessBlocks([finished, reversed, pending, read]).diff).toEqual({
			additions: 10,
			deletions: 10,
			estimated: false,
		});
		expect(summarizeProcessBlocks([read]).diff).toBeNull();
	});

	it("按类别数量生成语义分组标题", () => {
		const labels = {
			search: "搜索",
			read: "读取文件",
			write: "修改文件",
			shell: "执行命令",
			codemode: "运行脚本",
			skill: "加载技能",
			mcp: "调用 MCP",
			fallback: "处理中",
			joinSeparator: "、",
			andConnector: "并",
			etcSuffix: "等",
		};

		expect(buildSemanticGroupTitle(["read"], labels)).toBe("读取文件");
		expect(buildSemanticGroupTitle(["read", "search"], labels)).toBe("搜索并读取文件");
		expect(buildSemanticGroupTitle(["read", "search", "shell"], labels)).toBe("搜索、读取文件、执行命令");
		expect(buildSemanticGroupTitle(["read", "search", "shell", "mcp"], labels)).toBe("搜索、读取文件、执行命令等");
	});
});
