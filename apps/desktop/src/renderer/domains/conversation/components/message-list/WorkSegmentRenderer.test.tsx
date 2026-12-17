// @vitest-environment jsdom
import { Provider, createStore } from "jotai";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type * as ThemeChat from "@tengen-agent/theme-ui/chat";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			if (key === "messageList.progressGroup.thinkingActivity") return `思考：${values?.text}`;
			if (key === "messageList.progressGroup.fallbackTitle") return "正在处理";
			if (key === "messageList.progressGroup.genericRunning") return "正在处理…";
			if (key === "messageList.progressGroup.genericDone") return `完成了 ${values?.count} 步操作`;
			if (key === "messageList.progressGroup.actionCount") return `${values?.count} 次操作`;
			if (key === "messageList.progressGroup.thinking") return "正在思考";
			if (key === "messageList.progressGroup.thinkingLabel") return "思考";
			if (key === "messageList.processSummary.toolCount") return `${values?.count} 个工具`;
			if (key === "messageList.processSummary.shellCount") return `${values?.count} 条命令`;
			if (key === "messageList.processSummary.hasThinking") return "含思考";
			if (key === "messageList.processSummary.skillChip") return `技能: ${values?.name}`;
			if (key === "messageList.processSummary.mcpChip") return `MCP: ${values?.server}`;
			if (key === "messageList.processSummary.errorCount") return `${values?.count} 项异常`;
			if (key === "messageList.processSummary.moreChip") return `+${values?.count}`;
			if (key.endsWith(".diffCounts")) return `${key}: ${values?.counts}`;
			return key;
		},
	}),
}));

vi.mock("@tengen-agent/theme-ui/chat/ProgressGroupView", async (importOriginal) => {
	const original = await importOriginal<typeof ThemeChat>();
	return {
	...original,
	ProgressGroup: {
		// 纯展示、不读上下文的文字部件直接用真实实现。
		RowLabel: original.ProgressGroup.RowLabel,
		RowText: original.ProgressGroup.RowText,
		RowSecondary: original.ProgressGroup.RowSecondary,
		Root: ({
			children,
			done,
			expanded,
		}: {
			children: ReactNode;
			done: boolean;
			expanded?: boolean;
		}) => (
			<div data-group-status={done ? "done" : "running"} data-group-expanded={String(Boolean(expanded))}>
				{children}
			</div>
		),
		Frame: ({ children }: { children: ReactNode }) => <div>{children}</div>,
		Trigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
		Status: () => <span data-testid="group-status" />,
		Title: ({ children }: { children: ReactNode }) => <span data-testid="group-title">{children}</span>,
		Meta: ({ children }: { children: ReactNode }) => <span data-testid="group-meta">{children}</span>,
		Chevron: () => null,
		Content: ({ children }: { children: ReactNode }) => <>{children}</>,
		RowRoot: ({ children, expanded }: { children: ReactNode; expanded?: boolean }) => (
			<div data-row-expanded={String(Boolean(expanded))}>{children}</div>
		),
		RowFrame: ({ children }: { children: ReactNode }) => <div>{children}</div>,
		RowTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
		RowStatus: () => null,
		RowChevron: () => null,
		RowContent: ({ children }: { children: ReactNode }) => <>{children}</>,
	},
	LiveThinkingView: ({ text }: { text: string }) => <span data-testid="live-thinking">{text}</span>,
	SegmentShell: ({ children }: { children: ReactNode }) => <>{children}</>,
	};
});

vi.mock("../blocks/ErrorBlock", () => ({ ErrorBlockView: () => null }));
vi.mock("../blocks/TextBlock", () => ({ TextBlockView: () => null }));
vi.mock("../blocks/ThinkingBlock", () => ({
	ConciseThinkingBlockView: ({ title, text, live }: { title?: string; text: string; live?: boolean }) => (
		<span data-testid="thinking-block" data-live={String(Boolean(live))}>
			<span data-testid="thinking-title">{title}</span>
			<span data-testid="thinking-text">{text}</span>
		</span>
	),
}));
vi.mock("../blocks/ToolCallBlock", () => ({
	ToolCallBlockView: () => <span data-testid="tool-details" data-embedded="no" />,
	EmbeddedToolCallBlockView: () => <span data-testid="tool-details" data-embedded="yes" />,
}));
vi.mock("../blocks/tool-views/shared/parse-tool", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	toolLabel: (block: { toolName: string; args: Record<string, unknown> }) => {
		const description = typeof block.args.description === "string" ? block.args.description.trim() : "";
		const mcpMatch = block.toolName.match(/^mcp_([^_]+)_(.+)$/);
		const isShell = block.toolName === "bash" || block.toolName === "shell";
		const name = mcpMatch
			? mcpMatch[2]
			: isShell
				? "执行命令"
				: block.toolName === "invoke_skill"
					? "加载技能"
					: block.toolName === "generate_image"
						? "生成图片"
						: block.toolName === "glob"
							? "匹配文件"
							: `工具 ${block.toolName}`;
		const rawPath = typeof block.args.path === "string" ? block.args.path : "";
		const fileName = rawPath ? (rawPath.split(/[/\\]/).filter(Boolean).pop() ?? rawPath) : "";
		const pattern = typeof block.args.pattern === "string" ? block.args.pattern : "";
		const command = isShell && typeof block.args.command === "string" ? `$ ${block.args.command}` : "";
		const skillArgs = typeof block.args.args === "string" ? block.args.args : "";
		const primaryArg = command || fileName || pattern || skillArgs;
		// 与真实 toolLabel 同一规则：命令与匹配模式标记为代码，有描述时主参数退到位置三。
		const isCode = Boolean(command || (!fileName && pattern));
		const fullPath = rawPath || undefined;
		return {
			name,
			detail: description || primaryArg,
			...(!description && fullPath ? { detailTitle: fullPath } : {}),
			...(!description && isCode ? { detailIsCode: true } : {}),
			...(description && primaryArg ? { secondary: primaryArg } : {}),
			...(description && fullPath ? { secondaryTitle: fullPath } : {}),
			...(description && isCode ? { secondaryIsCode: true } : {}),
		};
	},
	toolIcon: (_name: string, options?: { isBackground?: boolean }) =>
		options?.isBackground ? "icon-[solar--server-square-cloud-linear]" : "icon-[solar--settings-linear]",
	getShellExecutionKind: (block: { toolName: string; args: Record<string, unknown> }) => {
		if (block.toolName !== "bash" && block.toolName !== "shell") return null;
		return block.args.run_in_background === true ? "background" : "foreground";
	},
	parseMcpTool: (name: string) => {
		const match = name.match(/^mcp_([^_]+)_(.+)$/);
		return match ? { server: match[1], tool: match[2] } : null;
	},
	getToolSkillName: (block: { toolName: string; args: Record<string, unknown> }) =>
		block.toolName === "invoke_skill" && typeof block.args.name === "string" ? block.args.name : null,
}));

import { chatDisplayPreferencesAtom, type ThinkingBlock, type ToolCallBlock } from "@shared/store/atoms";
import type { ProgressGroupSegment } from "./progressGroupModel";
import { WorkSegmentRenderer } from "./WorkSegmentRenderer";

function tool(toolName: string, overrides: Partial<ToolCallBlock> = {}): ToolCallBlock {
	return {
		type: "tool_call",
		toolCallId: `tool-${toolName}`,
		toolName,
		args: {},
		status: "pending",
		...overrides,
	};
}

function thinking(text: string): ThinkingBlock {
	return { type: "thinking", id: "thinking-1", text };
}

function stage(
	blocks: ProgressGroupSegment["blocks"],
	overrides: Partial<ProgressGroupSegment> = {},
): ProgressGroupSegment {
	return {
		type: "progress_group",
		id: "stage-1",
		stageId: "stage-1",
		label: "核对项目",
		closed: false,
		blocks,
		...overrides,
	};
}

afterEach(cleanup);

function renderSegment(segment: ProgressGroupSegment, isLiveActivity = true, exportMode = false): void {
	render(
		<Provider store={createStore()}>
			<WorkSegmentRenderer segment={segment} isLiveActivity={isLiveActivity} exportMode={exportMode} />
		</Provider>,
	);
}

describe("WorkSegmentRenderer live activity", () => {
	it("其他阶段开始请求或思考时不重算旧阶段的技能统计，旧阶段状态变化仍会展示", () => {
		let reads = 0;
		const skill = tool("invoke_skill", {
			status: "success",
			args: { get name() { reads++; return "pdf"; } },
		});
		const group = stage([skill], { closed: true });
		const store = createStore();
		const view = (live: boolean, segment = group) => (
			<Provider store={store}>
				<WorkSegmentRenderer
					segment={segment}
					isStreamingMessage
					isProcessSegment={live}
					modelRequesting={live}
					liveThinkingId={live ? "other" : null}
					thinkingActive={live}
				/>
			</Provider>
		);
		const { rerender } = render(view(false));
		const initialReads = reads;
		expect(screen.getAllByText("技能: pdf").length).toBeGreaterThan(0);
		rerender(view(true));
		expect(reads).toBe(initialReads);
		rerender(view(true, { ...group, blocks: [{ ...skill, status: "error" }] }));
		expect(screen.getByText("1 项异常")).toBeTruthy();
	});

	it("用当前工具阶段取代运行中阶段的笼统标题", () => {
		renderSegment(stage([tool("read", { currentPhase: "正在解析配置文件" })]));

		expect(screen.getByTestId("group-title").textContent).toBe("正在解析配置文件");
		expect(screen.getByTestId("group-title").closest("[data-group-status]")?.getAttribute("data-group-status")).toBe(
			"running",
		);
	});

	it("没有工具阶段时优先展示 agent 写的 description", () => {
		renderSegment(stage([tool("grep", { args: { description: "定位消息分组逻辑" } })]));

		expect(screen.getByTestId("group-title").textContent).toBe("定位消息分组逻辑");
	});

	it("没有工具阶段和 description 时回退到语义化工具名", () => {
		renderSegment(stage([tool("read")]));

		expect(screen.getByTestId("group-title").textContent).toBe("工具 read");
	});

	it("没有 pending 工具时展示最新 thinking 的单行尾部摘要", () => {
		const longThinking = `先核对现有行为\n${"继续分析边界条件".repeat(12)}`;
		renderSegment(stage([tool("read", { status: "success" }), thinking(longThinking)]));

		const title = screen.getByTestId("group-title").textContent ?? "";
		expect(title.startsWith("思考：…")).toBe(true);
		expect(title.endsWith("继续分析边界条件")).toBe(true);
		expect(Array.from(title.replace("思考：", ""))).toHaveLength(100);
	});

	it("并行调用时展示最近的仍在执行的工具", () => {
		renderSegment(
			stage([
				tool("read", { toolCallId: "read-1", args: { description: "读取配置" } }),
				tool("grep", { toolCallId: "grep-1", status: "success", args: { description: "搜索入口" } }),
			]),
		);

		expect(screen.getByTestId("group-title").textContent).toBe("读取配置");
	});

	it("阶段完成后恢复稳定 summary，不再展示实时活动", () => {
		renderSegment(
			stage([tool("read", { status: "success", currentPhase: "不应继续展示" })], {
				closed: true,
				summary: "已核对项目结构",
			}),
		);

		expect(screen.getByTestId("group-title").textContent).toBe("已核对项目结构");
		expect(screen.getByTestId("group-title").closest("[data-group-status]")?.getAttribute("data-group-status")).toBe(
			"done",
		);
	});

	it("非当前阶段保持 agent 的阶段标题", () => {
		renderSegment(stage([tool("read", { currentPhase: "不应覆盖旧阶段" })]), false);

		expect(screen.getByTestId("group-title").textContent).toBe("核对项目");
	});

	it("阶段行展开时直接出结果体，不再套一层技术头", () => {
		renderSegment(stage([tool("read", { status: "success" })]), false);

		expect(screen.getByTestId("tool-details").getAttribute("data-embedded")).toBe("yes");
	});

	it("进行中的 thinking 在原位展示实时正文，并且已带「思考」标题", () => {
		render(
			<Provider store={createStore()}>
				<WorkSegmentRenderer
					segment={{ type: "single", block: thinking("核对是否需要调整公共协议") }}
					isLiveActivity
					liveThinkingId="thinking-1"
				/>
			</Provider>,
		);

		expect(screen.getByTestId("thinking-block").getAttribute("data-live")).toBe("true");
		expect(screen.getByTestId("thinking-text").textContent).toBe("核对是否需要调整公共协议");
		expect(screen.getByTestId("thinking-title").textContent).toBe("思考");
	});

	it("阶段组内进行中的 thinking 也留在组内，不提升到组外", () => {
		render(
			<Provider store={createStore()}>
				<WorkSegmentRenderer
					segment={stage([tool("read", { status: "success" }), thinking("正在核对公共协议")])}
					isLiveActivity
					liveThinkingId="thinking-1"
				/>
			</Provider>,
		);

		expect(screen.getByTestId("thinking-block").getAttribute("data-live")).toBe("true");
		expect(screen.getByTestId("thinking-text").textContent).toBe("正在核对公共协议");
		expect(screen.getByTestId("thinking-title").textContent).toBe("思考");
		expect(screen.getByTestId("group-title").textContent).toBe("思考：正在核对公共协议");
	});

	it("非末段延迟展示的思考开始、结束时仍会原位更新", () => {
		const group = stage([thinking("等待放字")], { closed: true });
		const view = (liveThinkingId: string) => (
			<WorkSegmentRenderer segment={group} isStreamingMessage liveThinkingId={liveThinkingId} />
		);
		const { rerender } = render(view("other"));
		const body = screen.getByTestId("thinking-block");
		expect(body.getAttribute("data-live")).toBe("false");
		rerender(view("thinking-1"));
		expect(body.getAttribute("data-live")).toBe("true");
		rerender(view("other"));
		expect(body.getAttribute("data-live")).toBe("false");
		expect(screen.getByTestId("thinking-block")).toBe(body);
	});

	it("阶段实时标题不透出尚未写完的尾词，思考正文不受摘要影响", () => {
		const text = "Check the configur";
		render(
			<Provider store={createStore()}>
				<WorkSegmentRenderer segment={stage([thinking(text)])} isLiveActivity liveThinkingId="thinking-1" />
			</Provider>,
		);
		expect(screen.getByTestId("group-title").textContent).toBe("思考：Check the");
		expect(screen.getByTestId("thinking-text").textContent).toBe(text);
	});

	it("流式结束后的历史 thinking 折叠条只说「思考」", () => {
		render(
			<Provider store={createStore()}>
				<WorkSegmentRenderer segment={{ type: "single", block: thinking("已核对公共协议") }} />
			</Provider>,
		);

		expect(screen.getByTestId("thinking-title").textContent).toBe("思考");
		expect(screen.getByTestId("thinking-block").getAttribute("data-live")).toBe("false");
	});

	it("阶段组内的历史 thinking 折叠条只说「思考」", () => {
		renderSegment(stage([tool("read", { status: "success" }), thinking("已核对公共协议")], { closed: true }), false);

		expect(screen.getByTestId("thinking-title").textContent).toBe("思考");
	});

	it("Skill、MCP、Shell 及其他工具阶段行统一展示工具身份前缀、说明与宽屏次要参数", () => {
		renderSegment(
			stage(
				[
					tool("invoke_skill", { status: "success", args: { name: "pdf", description: "解析 PDF 表格" } }),
					tool("mcp_github_list_prs", { status: "success", args: { description: "获取开放 PR" } }),
					tool("bash", {
						status: "success",
						args: {
							description: "将生成的海报保存到当前工作目录并校验格式",
							command: "python -c 'print(1)'",
						},
					}),
					tool("generate_image", {
						status: "success",
						args: { description: "生成悟空首次变身超级赛亚人4的竖版海报" },
					}),
					tool("read", {
						status: "success",
						args: { description: "查看海报成图与标题", path: "poster.png" },
					}),
					tool("glob", {
						status: "success",
						args: { pattern: "*.png" },
					}),
				],
				{ closed: true, summary: "执行外部工具" },
			),
			false,
		);

		expect(screen.getAllByText("技能: pdf")).toHaveLength(2);
		expect(screen.getAllByText("MCP: github")).toHaveLength(2);
		expect(screen.getByText("list_prs")).toBeTruthy();
		expect(screen.getByText("执行命令")).toBeTruthy();
		expect(screen.getByText("将生成的海报保存到当前工作目录并校验格式")).toBeTruthy();
		expect(screen.getByText("$ python -c 'print(1)'")).toBeTruthy();
		expect(screen.getByText("生成图片")).toBeTruthy();
		expect(screen.getByText("生成悟空首次变身超级赛亚人4的竖版海报")).toBeTruthy();
		expect(screen.getByText("工具 read")).toBeTruthy();
		expect(screen.getByText("查看海报成图与标题")).toBeTruthy();
		expect(screen.getByText("poster.png")).toBeTruthy();
		expect(screen.getByText("匹配文件")).toBeTruthy();
		expect(screen.getByText("*.png")).toBeTruthy();
	});

	it("行内样式跟着位置走：有描述时主参数在位置三，没有描述时主参数就在位置二；命令与匹配模式始终等宽", () => {
		renderSegment(
			stage(
				[
					tool("bash", {
						toolCallId: "described-shell",
						status: "success",
						args: { description: "查看提交历史", command: "git log --oneline" },
					}),
					tool("bash", { toolCallId: "bare-shell", status: "success", args: { command: "git status" } }),
					tool("read", { toolCallId: "bare-read", status: "success", args: { path: "src/ThinkingBlockView.tsx" } }),
					tool("glob", { toolCallId: "bare-glob", status: "success", args: { pattern: "**/*.ts" } }),
				],
				{ closed: true, summary: "核对提交" },
			),
			false,
		);

		const slotOf = (text: string) => screen.getByText(text).getAttribute("data-process-slot");
		const isMono = (text: string) => screen.getByText(text).className.includes("font-mono");

		// 执行命令带描述：标题 → 描述 → 命令。
		expect(screen.getAllByText("执行命令").map((node) => node.getAttribute("data-process-slot"))).toEqual([
			"title",
			"title",
		]);
		expect(slotOf("查看提交历史")).toBe("detail");
		expect(isMono("查看提交历史")).toBe(false);
		expect(slotOf("$ git log --oneline")).toBe("secondary");
		expect(isMono("$ git log --oneline")).toBe(true);

		// 没有描述：命令、文件名、匹配模式都在位置二，只有命令与匹配模式用等宽。
		expect(slotOf("$ git status")).toBe("detail");
		expect(isMono("$ git status")).toBe(true);
		expect(slotOf("ThinkingBlockView.tsx")).toBe("detail");
		expect(isMono("ThinkingBlockView.tsx")).toBe(false);
		expect(slotOf("**/*.ts")).toBe("detail");
		expect(isMono("**/*.ts")).toBe(true);
		expect(document.body.querySelectorAll("[data-process-slot='secondary']")).toHaveLength(1);
	});

	it("流式执行期间当前活跃小组默认展开，完成后自动收起", () => {
		const store = createStore();
		const running = stage([tool("read", { status: "pending" })], { closed: false });
		const { rerender } = render(
			<Provider store={store}>
				<WorkSegmentRenderer segment={running} isLiveActivity isStreamingMessage />
			</Provider>,
		);

		expect(
			screen.getByTestId("group-title").closest("[data-group-expanded]")?.getAttribute("data-group-expanded"),
		).toBe("true");

		const finished = stage([tool("read", { status: "success" })], { closed: true, summary: "已核对" });
		rerender(
			<Provider store={store}>
				<WorkSegmentRenderer segment={finished} isLiveActivity={false} isStreamingMessage />
			</Provider>,
		);

		expect(
			screen.getByTestId("group-title").closest("[data-group-expanded]")?.getAttribute("data-group-expanded"),
		).toBe("false");
	});

	it("子过程包含异常工具时在子过程标题行显示异常标签，无异常时不显示", () => {
		const { rerender } = render(
			<Provider store={createStore()}>
				<WorkSegmentRenderer
					segment={stage(
						[
							tool("bash", { toolCallId: "bash-1", status: "error", args: { command: "go test" } }),
							tool("read", { toolCallId: "read-1", status: "success", isError: true }),
							tool("glob", { toolCallId: "glob-1", status: "success" }),
						],
						{ closed: true, summary: "核对回归测试" },
					)}
					isLiveActivity={false}
				/>
			</Provider>,
		);

		expect(screen.getByText("2 项异常")).toBeTruthy();

		rerender(
			<Provider store={createStore()}>
				<WorkSegmentRenderer
					segment={stage([tool("glob", { toolCallId: "glob-2", status: "success" })], {
						id: "stage-clean",
						closed: true,
						summary: "创建中文提交",
					})}
					isLiveActivity={false}
				/>
			</Provider>,
		);

		expect(screen.queryByText(/项异常/)).toBeNull();
	});

	it("文件读取阶段行只展示文件名，鼠标悬浮弹出 Radix Tooltip 显示完整绝对路径", async () => {
		const user = userEvent.setup();
		renderSegment(
			stage(
				[
					tool("read", {
						toolCallId: "read-abs",
						status: "success",
						args: { path: "E:/Projects/tengen/resources/responses/responses.d.ts" },
					}),
				],
				{ closed: true, summary: "确认 SDK 定义" },
			),
			false,
		);

		const fileNameEl = screen.getByText("responses.d.ts");
		expect(fileNameEl.getAttribute("title")).toBeNull();
		expect(screen.queryByText(/resources\/responses\/responses\.d\.ts/)).toBeNull();

		await user.hover(fileNameEl);
		const tooltip = await screen.findByRole("tooltip");
		expect(tooltip.textContent).toBe("E:/Projects/tengen/resources/responses/responses.d.ts");
	});

	it("导出模式下文件操作行回退为原生 title 属性保存完整路径", () => {
		renderSegment(
			stage(
				[
					tool("read", {
						toolCallId: "read-export",
						status: "success",
						args: { path: "E:/Projects/tengen/providers/events.ts" },
					}),
				],
				{ closed: true, summary: "导出测试" },
			),
			false,
			true,
		);

		const fileNameEl = screen.getByText("events.ts");
		expect(fileNameEl.getAttribute("title")).toBe("E:/Projects/tengen/providers/events.ts");
	});

	it("子过程标题行像总过程一样使用图标+数字统计工具/命令/思考，并展示 Skill 与 MCP 胶囊而非笼统的「N 次操作」", () => {
		const store = createStore();
		render(
			<Provider store={store}>
				<WorkSegmentRenderer
					segment={stage(
						[
							thinking("核对发布产物构成"),
							tool("read", { toolCallId: "r1", status: "success", args: { path: "package.json" } }),
							tool("grep", { toolCallId: "g1", status: "success", args: { pattern: "builder" } }),
							tool("bash", { toolCallId: "b1", status: "success", args: { command: "ls -la" } }),
							tool("invoke_skill", { toolCallId: "s1", status: "success", args: { name: "diagnose" } }),
							tool("mcp_github_list_releases", { toolCallId: "m1", status: "success" }),
						],
						{ closed: true, summary: "确认桌面发布配置与本地样本" },
					)}
					isLiveActivity={false}
				/>
			</Provider>,
		);

		expect(screen.queryByText(/次操作/)).toBeNull();
		// 共 5 次工具调用，其中 1 次 bash → 4 个非命令工具 + 1 条命令 + 1 次思考
		expect(screen.getByLabelText("4 个工具").textContent).toBe("4");
		expect(screen.getByLabelText("1 条命令").textContent).toBe("1");
		expect(screen.getByLabelText("含思考").textContent).toBe("1");
		expect(screen.getAllByText("技能: diagnose").length).toBeGreaterThanOrEqual(1);
		expect(screen.getAllByText("MCP: github").length).toBeGreaterThanOrEqual(1);
	});

	it("启发式 tool_group 子过程同样使用图标+数字统计，并在关闭 showThinking 时隐藏思考计数", () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { showThinking: false });
		render(
			<Provider store={store}>
				<WorkSegmentRenderer
					segment={{
						type: "tool_group",
						blocks: [
							thinking("隐藏思考"),
							tool("read", { toolCallId: "r2", status: "success" }),
							tool("bash", { toolCallId: "b2", status: "success", args: { command: "pwd" } }),
						],
					}}
					isLiveActivity={false}
				/>
			</Provider>,
		);

		expect(screen.queryByText(/次操作/)).toBeNull();
		expect(screen.getByLabelText("1 个工具").textContent).toBe("1");
		expect(screen.getByLabelText("1 条命令").textContent).toBe("1");
		expect(screen.queryByLabelText("含思考")).toBeNull();
	});

	it("工作组标题显示累计行数，已完成的 write 与 edit 子行各自展示增删，非实时的未完成工具不展示", () => {
		const store = createStore();
		render(
			<Provider store={store}>
				<WorkSegmentRenderer
					segment={stage(
						[
							tool("write", {
								toolCallId: "w1",
								status: "success",
								args: { path: "mise.toml", content: "a\nb\n" },
								uiDetails: { diffStats: { additions: 20, deletions: 0 } },
							}),
							tool("edit", {
								toolCallId: "e1",
								status: "success",
								args: { path: "scripts/test.mjs" },
								uiDetails: { diff: ["-1 old", "+1 newA", "+2 newB", "+3 newC"].join("\n") },
							}),
							tool("write", {
								toolCallId: "w2",
								status: "pending",
								args: { path: "pending.toml", content: "line\n" },
							}),
						],
						{ closed: true, summary: "编写配置与测试" },
					)}
					isLiveActivity={false}
				/>
			</Provider>,
		);

		expect(screen.getByText("+20").className).toContain("text-emerald-400");
		const editDiff = screen.getByRole("img", { name: "toolCall.diffCounts: +3 −1" });
		expect(within(editDiff).getByText("+3").className).toContain("text-emerald-400");
		expect(within(editDiff).getByText("−1").className).toContain("text-destructive");
		expect(screen.getByRole("img", { name: "messageList.processSummary.diffCounts: +23 −1" }).textContent).toBe("+23−1");
		expect(screen.queryByText("+1")).toBeNull();
	});

	it("阶段内正在调用的工具默认保持折叠，不因频繁工具调用引起高度跳动", () => {
		const store = createStore();
		const runningSegment = stage(
			[
				tool("read", { toolCallId: "done-1", status: "success", args: { path: "a.ts" } }),
				tool("bash", {
					toolCallId: "live-2",
					status: "pending",
					args: { command: "bun test" },
					streamingOutput: "running...",
				}),
			],
			{ closed: false, summary: "执行测试" },
		);

		const { container } = render(
			<Provider store={store}>
				<WorkSegmentRenderer segment={runningSegment} isLiveActivity isStreamingMessage />
			</Provider>,
		);

		const rows = Array.from(container.querySelectorAll("[data-row-expanded]"));
		const doneRow = rows.find((row) => row.textContent?.includes("a.ts"));
		const liveRow = rows.find((row) => row.textContent?.includes("bun test"));
		expect(doneRow?.getAttribute("data-row-expanded")).toBe("false");
		expect(liveRow?.getAttribute("data-row-expanded")).toBe("false");
	});
});

vi.mock("@tengen-agent/theme-ui/chat/LiveThinkingView", () => import("@tengen-agent/theme-ui/chat/ProgressGroupView"));

vi.mock("@tengen-agent/theme-ui/chat/MessageBlockSegmentsView", () => import("@tengen-agent/theme-ui/chat/ProgressGroupView"));
