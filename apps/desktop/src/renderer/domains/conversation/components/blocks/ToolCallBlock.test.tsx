// @vitest-environment jsdom
import { i18n, initI18n } from "@shared/i18n";
import type { ToolCallBlock } from "@shared/store/atoms";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { atom, createStore, Provider } from "jotai";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConversationFeedContext, createConversationFeed } from "../../conversation-view/feed";
import { ToolCallBlockView } from "./ToolCallBlock";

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
