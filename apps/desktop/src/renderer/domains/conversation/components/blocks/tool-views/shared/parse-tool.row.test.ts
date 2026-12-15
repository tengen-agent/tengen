// @vitest-environment jsdom

import { i18n, initI18n } from "@shared/i18n";
import type { ToolCallBlock } from "@shared/store/atoms";
import { beforeAll, describe, expect, it } from "vitest";
import { formatFileName, resolveToolAbsolutePath } from "./format";
import {
	bashHeaderLabel,
	getShellExecutionKind,
	getToolSkillName,
	toolCallDurationMs,
	toolCallIconColorClass,
	toolIcon,
	toolLabel,
} from "./parse-tool";

beforeAll(async () => {
	initI18n();
	await i18n.changeLanguage("zh");
});

function block(toolName: string, args: Record<string, unknown>): ToolCallBlock {
	return {
		type: "tool_call",
		toolCallId: "call-1",
		toolName,
		args,
		status: "success",
	};
}

it("主控工具按动作显示本地化标签，非派发操作不暴露完整提示词", () => {
	const append = block("subagent_master", { action: "append", summary: "检查排队顺序", prompt: "访问完整任务上下文" });
	expect(toolLabel(append, true)).toEqual({ name: "追加任务", detail: "检查排队顺序" });
	expect(toolLabel(block("subagent_master", { action: "capacity" }), true).name).toBe("查看子代理并发与排队名额");
	expect(toolLabel(block("subagent_master", { action: "list_types" }), true).name).toBe("查看子代理类型");
	expect(toolLabel(block("subagent_master", { action: "result" }), true).name).toBe("读取子代理结果");
});

describe("toolCallIconColorClass", () => {
	it("paints success green and keeps pending muted", () => {
		expect(toolCallIconColorClass("success")).toBe("text-emerald-400");
		expect(toolCallIconColorClass("pending")).toBe("text-muted-foreground/50");
	});

	it("paints the icon when the call failed", () => {
		expect(toolCallIconColorClass("error")).toBe("text-destructive/70");
		expect(toolCallIconColorClass("success", true)).toBe("text-destructive/70");
	});
});

describe("tool disclosure cards", () => {
	const loaded = {
		kind: "loaded" as const,
		query: "select:render_chart,generate_image",
		activated: [
			{ name: "render_chart", summary: "Render a chart" },
			{ name: "generate_image", summary: "Generate an image" },
		],
		alreadyActive: [],
	};

	it("shows which tools tool_search loaded", () => {
		const search = { ...block("tool_search", { query: "chart image" }), uiDetails: { toolSearch: loaded } };
		expect(toolLabel(search)).toEqual({ name: "tool_search", detail: "render_chart, generate_image" });
	});

	it("falls back to the query while the search is running or matched nothing", () => {
		expect(toolLabel(block("tool_search", { query: "chart image" }))).toEqual({
			name: "tool_search",
			detail: "chart image",
		});
		const empty = {
			...block("tool_search", { query: "zzz" }),
			uiDetails: { toolSearch: { ...loaded, activated: [] } },
		};
		expect(toolLabel(empty).detail).toBe("zzz");
	});

	it("labels a call to an unloaded tool as a normal step, not a failure", () => {
		const details = { toolSearch: { kind: "not_loaded" as const, toolName: "generate_image" } };
		const called = {
			...block("generate_image", { prompt: "a cat" }),
			status: "error" as const,
			isError: true,
			uiDetails: details,
		};
		expect(toolLabel(called).name).toBe("generate_image");
		expect(toolLabel(called).detail).not.toBe("");
		expect(toolCallIconColorClass("error", true, details)).toBe("text-muted-foreground/60");
		expect(toolCallIconColorClass("error", true)).toBe("text-destructive/70");
	});
});

describe("toolCallDurationMs", () => {
	it("shows the live elapsed ticker while pending", () => {
		expect(toolCallDurationMs("pending", undefined, 0)).toBe(0);
		expect(toolCallDurationMs("pending", undefined, 1500)).toBe(1500);
		expect(toolCallDurationMs("pending", 5000, null)).toBeNull();
	});

	it("shows the recorded duration for completed calls, including sub-second", () => {
		expect(toolCallDurationMs("success", 12, null)).toBe(12);
		expect(toolCallDurationMs("success", 1200, null)).toBe(1200);
		expect(toolCallDurationMs("error", 2400, null)).toBe(2400);
		expect(toolCallDurationMs("success", undefined, null)).toBeNull();
	});
});

describe("formatFileName & resolveToolAbsolutePath", () => {
	it("extracts filename with extension for Windows and POSIX paths and preserves roots", () => {
		expect(formatFileName("E:\\Projects\\tengen\\resources\\responses\\responses.d.ts")).toBe("responses.d.ts");
		expect(formatFileName("/Users/dev/app/src/providers/openai-responses/events.ts")).toBe("events.ts");
		expect(formatFileName("poster.png")).toBe("poster.png");
		expect(formatFileName(".")).toBe(".");
		expect(formatFileName("C:\\")).toBe("C:\\");
	});

	it("resolves relative paths against local and SSH workspace cwd", () => {
		expect(
			resolveToolAbsolutePath(
				"packages/ai/src/providers/openai-responses/adapter.ts",
				"E:\\Projects\\TypeScript\\tengen",
			),
		).toBe("E:/Projects/TypeScript/tengen/packages/ai/src/providers/openai-responses/adapter.ts");
		expect(resolveToolAbsolutePath("src/a.ts", "ssh://devbox/srv/app")).toBe("/srv/app/src/a.ts");
		expect(resolveToolAbsolutePath("https://example.com/a/b/c", "/repo")).toBe("https://example.com/a/b/c");
		expect(resolveToolAbsolutePath("src/a.ts", null)).toBe("src/a.ts");
	});
});

describe("toolLabel", () => {
	it("keeps the aliased tool name primary, shows basename with extension, and exposes absolute path tooltip in Work mode", () => {
		expect(
			toolLabel(
				block("read", {
					description: "核对团队会话的展示逻辑",
					path: "C:/workspace/teamChatModel.ts",
				}),
				true,
			),
		).toEqual({
			name: "读取",
			detail: "核对团队会话的展示逻辑",
			secondary: "teamChatModel.ts",
			secondaryTitle: "C:/workspace/teamChatModel.ts",
		});
	});

	it("shows only filename with extension for read/write/edit without description and resolves absolute path via cwd", () => {
		expect(
			toolLabel(
				block("read", {
					path: "node_modules/openai/resources/responses/responses.d.ts",
				}),
				true,
				"E:/Projects/TypeScript/tengen",
			),
		).toEqual({
			name: "读取",
			detail: "responses.d.ts",
			detailTitle: "E:/Projects/TypeScript/tengen/node_modules/openai/resources/responses/responses.d.ts",
		});

		const editBlock: ToolCallBlock = {
			...block("edit", { file_path: "packages/ai/src/providers/openai-responses/adapter.ts" }),
			uiDetails: { firstChangedLine: 42 },
		};
		expect(toolLabel(editBlock, true, "/workspace/tengen")).toEqual({
			name: "修改",
			detail: "adapter.ts:42",
			detailTitle: "/workspace/tengen/packages/ai/src/providers/openai-responses/adapter.ts",
		});

		expect(toolLabel(block("write", { path: "E:\\Projects\\tengen\\notes\\summary.md" }), false)).toEqual({
			name: "write",
			detail: "summary.md",
			detailTitle: "E:/Projects/tengen/notes/summary.md",
		});
	});

	it("applies basename + absolute path tooltip to html_to_pdf and attachment file tools", () => {
		expect(toolLabel(block("html_to_pdf", { input: "docs/specs/report.html" }), true, "/work")).toEqual({
			name: "转 PDF",
			detail: "report.html",
			detailTitle: "/work/docs/specs/report.html",
		});

		expect(toolLabel(block("im_send_attachment", { path: "/tmp/exports/poster.png" }), true)).toEqual({
			name: "发送附件",
			detail: "poster.png",
			detailTitle: "/tmp/exports/poster.png",
		});
	});

	it("keeps the technical name primary outside Work mode", () => {
		expect(toolLabel(block("custom_tool", { description: "执行自定义操作" }))).toEqual({
			name: "custom_tool",
			detail: "执行自定义操作",
		});
	});

	it("keeps the MCP tool name primary and distinguishes file paths, directories, and URLs", () => {
		expect(
			toolLabel(block("mcp_github_search_code", { description: "查找重复会话的实现", path: "src" }), true),
		).toEqual({ name: "search_code", detail: "查找重复会话的实现", secondary: "src" });

		expect(toolLabel(block("mcp_fs_read_file", { file_path: "packages/ai/src/events.ts" }), true, "/repo")).toEqual({
			name: "read_file",
			detail: "events.ts",
			detailTitle: "/repo/packages/ai/src/events.ts",
		});

		expect(toolLabel(block("mcp_web_fetch", { url: "https://example.com/a/b/c/docs.html" }), true, "/repo")).toEqual({
			name: "fetch",
			detail: ".../b/c/docs.html",
			detailTitle: "https://example.com/a/b/c/docs.html",
		});
	});

	it("marks commands and search patterns as code wherever they land, and moves them to the third slot when described", () => {
		expect(toolLabel(block("bash", { command: "git status\nmore" }), true)).toEqual({
			name: "执行命令",
			detail: "$ git status",
			detailIsCode: true,
		});
		expect(toolLabel(block("bash", { description: "查看提交历史", command: "git log --oneline" }), true)).toEqual({
			name: "执行命令",
			detail: "查看提交历史",
			secondary: "$ git log --oneline",
			secondaryIsCode: true,
		});
		expect(toolLabel(block("grep", { pattern: "useMessageReveal" }), true)).toEqual({
			name: "搜索",
			detail: "/useMessageReveal/",
			detailIsCode: true,
		});
		// 文件名不是代码：没有描述时在第二位置、正文字体。
		expect(toolLabel(block("read", { path: "src/a.ts" }), true).detailIsCode).toBeUndefined();
	});

	it("extracts pattern and path preview for glob calls", () => {
		expect(toolLabel(block("glob", { pattern: "**/*.png" }), true)).toEqual({
			name: "匹配文件",
			detail: "**/*.png",
			detailIsCode: true,
		});
		expect(
			toolLabel(block("glob", { description: "查找生成的海报", pattern: "*.png", path: "output" }), true),
		).toEqual({
			name: "匹配文件",
			detail: "查找生成的海报",
			secondary: "output · *.png",
			secondaryIsCode: true,
		});
		expect(toolLabel(block("glob", { pattern: "*.png", path: "assets/output" }), true, "/repo")).toEqual({
			name: "匹配文件",
			detail: "assets/output · *.png",
			detailTitle: "/repo/assets/output",
			detailIsCode: true,
		});
		// 只传目录时是普通路径，不按代码显示。
		expect(toolLabel(block("glob", { path: "assets" }), true).detailIsCode).toBeUndefined();
	});

	it("extracts skill name and arguments for invoke_skill and maps semantic solar icons", () => {
		const skillBlock = block("invoke_skill", { name: "pdf", args: "extract tables" });
		expect(getToolSkillName(skillBlock)).toBe("pdf");
		expect(toolLabel(skillBlock, false)).toEqual({
			name: "invoke_skill",
			detail: "pdf · extract tables",
		});
		// Work 模式里技能名在标签上，行内只放参数。
		expect(toolLabel(skillBlock, true).detail).toBe("extract tables");
		expect(toolIcon("invoke_skill")).toBe("skill");
		expect(toolIcon("mcp_github_list_prs")).toBe("icon-[solar--plug-circle-linear]");
		expect(toolIcon("bash")).toBe("shell");
		expect(toolIcon("bash", { isBackground: true })).toBe("icon-[solar--server-square-cloud-linear]");
		expect(toolIcon("task_output")).toBe("icon-[solar--file-terminal-linear]");
		expect(toolIcon("task_stop")).toBe("icon-[solar--stop-circle-linear]");
		expect(toolIcon("edit")).toBe("edit");
		expect(toolIcon("write")).toBe("write");
		expect(toolIcon("generate_image")).toBe("icon-[solar--gallery-add-linear]");
		expect(toolIcon("todo")).toBe("todo");
		expect(toolIcon("dir_tree")).toBe("tree");
		expect(toolIcon("glob")).toBe("glob");
		expect(toolIcon("grep")).toBe("search");
		expect(toolIcon("codemode")).toBe("codemode");
		expect(toolIcon("unknown_plugin_tool")).toBe("tool");
	});

	it("distinguishes background bash launches, auto-promoted commands, and task_output/task_stop titles", () => {
		const bgLaunch = block("bash", {
			description: "运行回归测试",
			command: "go test ./...",
			run_in_background: true,
		});
		expect(getShellExecutionKind(bgLaunch)).toBe("background");
		expect(toolLabel(bgLaunch, true)).toEqual({
			name: "启动后台任务",
			detail: "运行回归测试",
			secondary: "$ go test ./...",
			secondaryIsCode: true,
		});
		expect(toolLabel(bgLaunch, false)).toEqual({
			name: "bash",
			detail: "运行回归测试",
			secondary: "$ go test ./...",
			secondaryIsCode: true,
		});

		const promoted: ToolCallBlock = {
			...block("shell", { command: "npm run dev" }),
			result: "Command still running after 45s; auto-promoted to background task b2",
		};
		expect(getShellExecutionKind(promoted)).toBe("promoted");
		expect(toolLabel(promoted, true)).toEqual({
			name: "后台任务",
			detail: "$ npm run dev",
			detailIsCode: true,
		});

		expect(toolLabel(block("task_output", { task_id: "b1" }), true)).toEqual({
			name: "查看后台输出",
			detail: "b1",
			detailIsCode: true,
		});
		expect(toolLabel(block("task_stop", { task_id: "b1", description: "停止开发服务器" }), true)).toEqual({
			name: "停止后台任务",
			detail: "停止开发服务器",
			secondary: "b1",
			secondaryIsCode: true,
		});

		expect(bashHeaderLabel("success", "go test ./...", "foreground")).toBe("执行命令：go test ./...");
		expect(bashHeaderLabel("pending", "go test ./...", "background")).toBe("正在启动后台任务：go test ./...");
		expect(bashHeaderLabel("success", "go test ./...", "background")).toBe("启动后台任务：go test ./...");
		expect(bashHeaderLabel("success", "npm run dev", "promoted")).toBe("后台任务：npm run dev");
		expect(bashHeaderLabel("error", "go test ./...", "background")).toBe("后台任务启动失败：go test ./...");
	});
});
