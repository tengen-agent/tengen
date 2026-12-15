// @vitest-environment jsdom
import { i18n, initI18n } from "@shared/i18n";
import type { ToolCallBlock } from "@shared/store/atoms";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { atom, createStore, Provider } from "jotai";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConversationFeedContext, createConversationFeed } from "../../conversation-view/feed";
import { extractToolUiDetails } from "../../services/chat-service";
import { registerHistoryToolText } from "../../services/history-window-view";
import { MessageExpansionScope } from "../message-list/expansionStore";
import { WorkSegmentRenderer } from "../message-list/WorkSegmentRenderer";
import { EmbeddedToolCallBlockView, ToolCallBlockView } from "./ToolCallBlock";

beforeAll(async () => {
	initI18n();
	await i18n.changeLanguage("zh");
});

afterEach(cleanup);

function renderInWorkspace(
	block: ToolCallBlock,
	options: { cwd?: string; aliased?: boolean; exportMode?: boolean } = {},
) {
	const cwd = options.cwd ?? "E:\\Projects\\TypeScript\\tengen";
	const feed = createConversationFeed({
		key: "session-1",
		items: atom([]),
		workspace: { id: cwd, cwd, runtimeIds: [] },
	});
	return render(
		<Provider store={createStore()}>
			<ConversationFeedContext.Provider value={feed}>
				<ToolCallBlockView
					block={block}
					aliased={options.aliased ?? true}
					exportMode={options.exportMode ?? false}
				/>
			</ConversationFeedContext.Provider>
		</Provider>,
	);
}

function delayedRead(load: () => Promise<string>): ToolCallBlock {
	const block: ToolCallBlock = {
		type: "tool_call",
		toolCallId: "large-read",
		toolName: "read",
		args: { path: "example.txt" },
		status: "success",
		result: "",
	};
	registerHistoryToolText(block, load);
	return block;
}

describe("读取子代理结果", () => {
	const block: ToolCallBlock = {
		type: "tool_call",
		toolCallId: "check",
		toolName: "subagent_master",
		args: { action: "result", id: "task" },
		status: "success",
		result: "Model status message",
	};
	it.each([
		["running", "not_ready", "子代理仍在执行，完成后将自动通知。"],
		["queued", "not_ready", "子代理正在排队，完成后将自动通知。"],
		["pending", "not_ready", "子代理正在启动，完成后将自动通知。"],
		["completed", "empty", "子代理已完成，但没有返回正文。"],
		["interrupted", "unavailable", "子代理已中断，没有可用结果。"],
	])("展开 %s 的查询只显示本地化状态，历史回放与实时一致", async (status, result_status, label) => {
		const details = { status, result_status, result_count: 0 };
		const uiDetails = extractToolUiDetails({ details }, undefined);
		expect(extractToolUiDetails(undefined, details)).toEqual(uiDetails);
		const { container } = renderInWorkspace({ ...block, uiDetails });
		await userEvent.setup().click(screen.getByRole("button"));
		expect(screen.getByText(label)).toBeTruthy();
		expect(container.textContent).not.toContain(block.result);
	});
	it("嵌入展示失败任务的原因，不吞掉查询错误、正文或不匹配的状态", () => {
		const details = { status: "failed", result_status: "unavailable", result_count: 0, error: { message: "模型不可用" } };
		const uiDetails = extractToolUiDetails(undefined, details);
		const view = render(<EmbeddedToolCallBlockView block={{ ...block, uiDetails }} />);
		expect(screen.getByText(/子代理执行失败.*模型不可用/)).toBeTruthy();
		view.rerender(<EmbeddedToolCallBlockView block={{ ...block, uiDetails, status: "error", isError: true, result: "NOT_FOUND" }} />);
		expect(screen.getByText("NOT_FOUND")).toBeTruthy();
		expect(screen.getByText(i18n.t("chat:toolCall.error"))).toBeTruthy();
		view.rerender(<EmbeddedToolCallBlockView block={{ ...block, result: "成功正文" }} />);
		expect(screen.getByText("成功正文")).toBeTruthy();
		expect(extractToolUiDetails(undefined, { ...details, result_status: "not_ready" })).toBeUndefined();
	});
});

describe("大型历史工具结果", () => {
	it("展开才读取，保留复制所需的原始空白，收起即移除正文，重开重新读取", async () => {
		const user = userEvent.setup();
		let loads = 0;
		const text = "  first line\n\t<plain text>\n";
		const block = delayedRead(async () => ++loads === 1 ? text : "read again");
		const { container } = renderInWorkspace(block);
		const trigger = screen.getByRole("button");
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		expect(loads).toBe(0);
		await user.click(trigger);
		const result = await screen.findByText(/first line/);
		expect(result.textContent).toBe(text);
		const selection = window.getSelection();
		selection?.selectAllChildren(result);
		expect((await user.copy())?.getData("text/plain")).toBe(text);
		await user.click(trigger);
		expect(container.textContent).not.toContain("first line");
		expect(block.result).toBe("");
		await user.click(trigger);
		expect((await screen.findByText("read again")).textContent).toBe("read again");
	});

	it("快速收起并重开时忽略上一次展开的迟到结果", async () => {
		const user = userEvent.setup();
		let resolve!: (text: string) => void;
		const first = new Promise<string>((done) => { resolve = done; });
		let requests = 0;
		renderInWorkspace(delayedRead(async () => ++requests === 1 ? first : "current text"));
		const trigger = screen.getByRole("button");
		await user.click(trigger);
		expect(screen.getByRole("status").textContent).toBe(i18n.t("settings:loading"));
		await user.click(trigger);
		expect(screen.queryByRole("status")).toBeNull();
		await user.click(trigger);
		await screen.findByText("current text");
		await act(async () => resolve("stale text"));
		expect(screen.queryByText("stale text")).toBeNull();
		expect(screen.getByText("current text").textContent).toBe("current text");
	});

	it("展开阶段时不预读工具结果，实际展开工具时才加载，收起后立即移除", async () => {
		const user = userEvent.setup();
		let reads = 0;
		const block = delayedRead(async () => `output ${++reads}`);
		render(
			<Provider store={createStore()}>
				<MessageExpansionScope scope="history">
					<WorkSegmentRenderer
						segment={{
							type: "progress_group",
							id: "stage",
							stageId: "stage",
							label: "核对历史",
							closed: true,
							blocks: [block],
						}}
					/>
				</MessageExpansionScope>
			</Provider>,
		);
		await user.click(screen.getByRole("button", { name: /核对历史/ }));
		const tool = screen.getByRole("button", { name: /example.txt/ });
		expect(reads).toBe(0);
		await user.click(tool);
		await screen.findByText("output 1");
		await user.click(tool);
		expect(screen.queryByText("output 1")).toBeNull();
		await user.click(tool);
		expect((await screen.findByText("output 2")).textContent).toBe("output 2");
	});

	it("嵌入的工具行失败时可重试，相同调用 ID 对应的新块不复用旧正文", async () => {
		const user = userEvent.setup();
		let unavailable = true;
		const block = delayedRead(async () => {
			if (unavailable) throw new Error("internal error with private details");
			return "retried result";
		});
		const view = render(<EmbeddedToolCallBlockView block={block} />);
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain(i18n.t("settings:loadFailed"));
		expect(alert.textContent).not.toContain("private details");
		unavailable = false;
		await user.click(screen.getByRole("button", { name: i18n.t("settings:retry") }));
		await screen.findByText("retried result");
		expect(screen.queryByRole("alert")).toBeNull();
		view.rerender(<EmbeddedToolCallBlockView block={delayedRead(async () => "new source")} />);
		expect(screen.queryByText("retried result")).toBeNull();
		expect((await screen.findByText("new source")).textContent).toBe("new source");
	});
});

describe("ToolCallBlockView file path display and absolute path tooltip", () => {
	it("shows filename with extension, reveals full absolute path in Radix Tooltip on hover, and keeps click-to-expand working", async () => {
		const user = userEvent.setup();
		renderInWorkspace({
			type: "tool_call",
			toolCallId: "read-1",
			toolName: "read",
			args: { path: "packages/ai/src/providers/openai-responses/events.ts" },
			status: "success",
			result: "export type ResponseEvent = {};",
		});

		expect(screen.getByText("读取")).toBeTruthy();
		const fileName = screen.getByText("events.ts");
		expect(fileName.getAttribute("title")).toBeNull();
		expect(screen.queryByText(/openai-responses\/events\.ts/)).toBeNull();

		await user.hover(fileName);
		const tooltip = await screen.findByRole("tooltip");
		expect(tooltip.textContent).toBe(
			"E:/Projects/TypeScript/tengen/packages/ai/src/providers/openai-responses/events.ts",
		);

		await user.click(fileName);
		expect(screen.getByText("export type ResponseEvent = {};")).toBeTruthy();
	});

	it("shows filename in secondary slot when description exists and shows pure absolute path on hover", async () => {
		const user = userEvent.setup();
		renderInWorkspace({
			type: "tool_call",
			toolCallId: "edit-1",
			toolName: "edit",
			args: {
				description: "修正推理事件过滤分支",
				file_path: "packages/ai/src/providers/openai-responses/adapter.ts",
			},
			status: "success",
			uiDetails: { firstChangedLine: 42 },
		});

		expect(screen.getByText("修正推理事件过滤分支")).toBeTruthy();
		const secondaryFile = screen.getByText("adapter.ts:42");
		await user.hover(secondaryFile);
		const tooltip = await screen.findByRole("tooltip");
		expect(tooltip.textContent).toBe(
			"E:/Projects/TypeScript/tengen/packages/ai/src/providers/openai-responses/adapter.ts",
		);
	});

	it("falls back to native title attribute in exportMode", () => {
		renderInWorkspace(
			{
				type: "tool_call",
				toolCallId: "read-export",
				toolName: "read",
				args: { path: "packages/ai/src/providers/openai-responses/events.ts" },
				status: "success",
				result: "ok",
			},
			{ exportMode: true },
		);

		const fileName = screen.getByText("events.ts");
		expect(fileName.getAttribute("title")).toBe(
			"E:/Projects/TypeScript/tengen/packages/ai/src/providers/openai-responses/events.ts",
		);
	});

	it("renders +x and −y diff stats beside successful edit/write rows and hides them on error or pending", () => {
		const { rerender } = renderInWorkspace({
			type: "tool_call",
			toolCallId: "edit-stats-1",
			toolName: "edit",
			args: { file_path: "src/app.ts" },
			status: "success",
			uiDetails: {
				firstChangedLine: 10,
				diff: ["-10 old()", "+10 nextA()", "+11 nextB()"].join("\n"),
			},
		});

		const added = screen.getByText("+2");
		const removed = screen.getByText("−1");
		expect(added.className).toContain("text-emerald-400");
		expect(removed.className).toContain("text-destructive");

		const cwd = "E:\\Projects\\TypeScript\\tengen";
		const feed = createConversationFeed({
			key: "session-1",
			items: atom([]),
			workspace: { id: cwd, cwd, runtimeIds: [] },
		});
		rerender(
			<Provider store={createStore()}>
				<ConversationFeedContext.Provider value={feed}>
					<ToolCallBlockView
						block={{
							type: "tool_call",
							toolCallId: "write-stats-err",
							toolName: "write",
							args: { path: "mise.toml", content: "a\nb\n" },
							status: "error",
							isError: true,
							uiDetails: { diffStats: { additions: 2, deletions: 0 } },
						}}
						aliased
					/>
				</ConversationFeedContext.Provider>
			</Provider>,
		);

		expect(screen.queryByText("+2")).toBeNull();
	});

	it("非 bash 工具运行中默认折叠，手动点开可查看实时流式输出并平滑过渡到最终结果", async () => {
		const user = userEvent.setup();
		const store = createStore();
		const feed = createConversationFeed({
			key: "session-stream",
			items: atom([]),
			workspace: { id: "E:\\workspace", cwd: "E:\\workspace", runtimeIds: [] },
		});
		const { rerender } = render(
			<Provider store={store}>
				<ConversationFeedContext.Provider value={feed}>
					<ToolCallBlockView
						block={{
							type: "tool_call",
							toolCallId: "mcp-stream-1",
							toolName: "mcp_ci_run_build",
							args: { target: "desktop" },
							status: "pending",
							startedAt: 1_700_000_000_000,
							streamingOutput: "step 1: bundle\nstep 2: sign",
						}}
						aliased
					/>
				</ConversationFeedContext.Provider>
			</Provider>,
		);

		// 工具调用默认保持折叠，不因工具频繁执行造成高度抖动。
		const trigger = screen.getByRole("button");
		expect(trigger.getAttribute("aria-expanded")).toBe("false");

		await user.click(trigger);
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText(/step 2: sign/)).toBeTruthy();

		// 工具完成后保持用户手动展开状态，并无缝展示终态结果。
		rerender(
			<Provider store={store}>
				<ConversationFeedContext.Provider value={feed}>
					<ToolCallBlockView
						block={{
							type: "tool_call",
							toolCallId: "mcp-stream-1",
							toolName: "mcp_ci_run_build",
							args: { target: "desktop" },
							status: "success",
							startedAt: 1_700_000_000_000,
							durationMs: 900,
							result: "build complete",
						}}
						aliased
					/>
				</ConversationFeedContext.Provider>
			</Provider>,
		);

		expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText(/build complete/)).toBeTruthy();
	});
});
