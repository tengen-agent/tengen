// @vitest-environment jsdom

import { createConversationAgentMessage } from "@shared/conversation";
import { chatDisplayPreferencesAtom, type ChatConversationItem } from "@shared/store/atoms";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { atom, createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentMessage } from "./agent-message";
import { ConversationFeedContext, createConversationFeed } from "./feed";
import { ConversationMessageScope } from "./message-scope";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			if (key === "messageList.assistantFoldTip.work.expand") return "运行完成";
			if (key === "messageList.assistantFoldTip.work.collapse") return "运行完成";
			if (key === "messageList.assistantFoldTip.work.expandZero") return "运行完成";
			if (key === "messageList.assistantFoldTip.work.collapseZero") return "运行完成";
			if (key === "messageList.duration.seconds") return `${values?.seconds}秒`;
			if (key === "messageList.processSummary.toolCount") return `${values?.count} 个工具`;
			if (key === "messageList.processSummary.shellCount") return `${values?.count} 条命令`;
			if (key === "messageList.processSummary.codemodeCount") return `${values?.count} 次脚本`;
			if (key === "messageList.processSummary.subagentDispatchCount") return `${values?.count} 次子代理派发`;
			if (key === "messageList.processSummary.hasThinking") return "含思考";
			if (key === "messageList.processSummary.skillChip") return `技能: ${values?.name}`;
			if (key === "messageList.processSummary.mcpChip") return `MCP: ${values?.server}`;
			return key;
		},
	}),
}));
vi.mock("@shared/components/BotAvatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/MessageCardsHost", () => ({ MessageCardsHost: () => null }));

const reply = createConversationAgentMessage({ id: "a1", text: "answer", blocks: [] });

function Row({
	predicting = false,
	streaming = false,
	pendingLabel,
	message = reply,
	children,
}: {
	readonly predicting?: boolean;
	readonly streaming?: boolean;
	readonly pendingLabel?: string;
	readonly message?: typeof reply;
	readonly children: ReactNode;
}) {
	const feed = createConversationFeed({
		key: "conversation",
		items: atom<readonly ChatConversationItem[]>([message]),
		predicting: atom(predicting),
		streaming: atom(streaming),
		workspace: { id: "/repo", cwd: "/repo", runtimeIds: [] },
		...(pendingLabel ? { pendingLabel } : {}),
	});
	return (
		<ConversationFeedContext.Provider value={feed}>
			<ConversationMessageScope row={{ message, index: 0, isTail: true, isLastUserMessage: false }}>
				{children}
			</ConversationMessageScope>
		</ConversationFeedContext.Provider>
	);
}

afterEach(cleanup);

describe("AgentMessage parts", () => {
	it("模型请求、思考与并发工具依次接管活动图标，空档停在上一工具，完成后静止", () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { smoothStreaming: false, showThinking: true, autoCollapseCompletedGroups: false });
		const stage = { type: "tool_call" as const, toolCallId: "stage", toolName: "progress", args: { label: "核对" }, status: "success" as const };
		const read = { ...stage, toolName: "read", toolCallId: "r", status: "pending" as const, startedAt: 10 };
		const script = { ...read, toolName: "codemode", toolCallId: "c", startedAt: 11 };
		const done = { ...read, status: "success" as const, durationMs: 2 };
		const finished = { ...script, status: "success" as const, durationMs: 24 };
		const view = (blocks: typeof reply.blocks, activeModelCall?: number, thinkingActive = false, complete = false) => (
			<Provider store={store}>
				<Row streaming={!complete} message={{ ...reply, id: "activity", phase: complete ? "completed" : "streaming", text: "", blocks, activeModelCall, thinkingActive }}>
					<AgentMessage.Root><AgentMessage.Fold /><AgentMessage.Content /></AgentMessage.Root>
				</Row>
			</Provider>
		);
		const { container, rerender } = render(view([], 0));
		const active = () => Array.from(container.querySelectorAll("[data-execution-icon][data-active]"), (node) => node.getAttribute("data-execution-icon"));
		expect(active()).toEqual(["model"]);
		rerender(view([stage, { type: "thinking", id: "th", text: "分析" }], 0, true));
		expect(active()).toEqual(["thinking", "thinking", "thinking"]);
		rerender(view([stage, read]));
		expect(active()).toEqual(["read", "read", "read"]);
		rerender(view([stage, read, script]));
		expect(active()).toEqual(["read", "read", "read", "codemode"]);
		rerender(view([stage, done, script]));
		expect(active()).toEqual(["codemode", "codemode", "codemode"]);
		rerender(view([stage, done, finished]));
		expect(active()).toEqual([]);
		expect(container.querySelectorAll("[data-execution-icon='codemode']")).toHaveLength(3);
		expect(screen.getAllByLabelText("1 次脚本")).toHaveLength(2);
		rerender(view([stage, done, finished], 1));
		expect(active()).toEqual(["model", "model"]);
		rerender(view([stage, done, finished, { type: "text", id: "end", text: "完成" }], undefined, false, true));
		expect(active()).toEqual([]);
		expect(container.querySelector("[data-execution-icon='completed']")).toBeTruthy();
	});

	it("流式派发按调用逐次累加，查询、完成、折叠和重新打开不改变派发次数", async () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { smoothStreaming: false });
		const first = {
			type: "tool_call" as const,
			toolCallId: "first",
			toolName: "subagent_master",
			args: { action: "dispatch", tasks: [{ type: "explorer" }, { type: "tester" }] },
			status: "success" as const,
		};
		const pair = [first, { ...first, toolCallId: "second" }];
		const calls = [...pair, { ...first, toolCallId: "result", args: { action: "result", id: "child" } }];
		const view = (blocks: typeof reply.blocks, complete = false) => (
			<Provider store={store}>
				<Row streaming={!complete} message={{ ...reply, phase: complete ? "completed" : "streaming", blocks }}>
					<AgentMessage.Root><AgentMessage.Fold /></AgentMessage.Root>
				</Row>
			</Provider>
		);
		const { rerender } = render(view([{ ...first, status: "pending", startedAt: 10 }]));
		expect(screen.getByLabelText("1 次子代理派发").textContent).toBe("1");
		expect(screen.queryByLabelText(/个工具/)).toBeNull();
		rerender(view(pair));
		expect(screen.getByLabelText("2 次子代理派发").textContent).toBe("2");
		rerender(view(calls));
		expect(screen.getByLabelText("1 个工具").textContent).toBe("1");
		expect(screen.getByLabelText("2 次子代理派发").title).toBe("2 次子代理派发");
		const completed = [...calls, { type: "text" as const, id: "answer", text: "回答" }];
		rerender(view(completed, true));
		const toggle = screen.getByRole("button", { name: /运行完成/ });
		for (const expanded of ["true", "false"]) {
			await userEvent.click(toggle);
			expect(toggle.getAttribute("aria-expanded")).toBe(expanded);
			expect(screen.getByLabelText("2 次子代理派发").textContent).toBe("2");
		}
		rerender(<></>);
		rerender(view([...completed], true));
		expect(screen.getByLabelText("2 次子代理派发").textContent).toBe("2");
	});

	it("renders only the parts placed in the template", () => {
		const { rerender } = render(
			<Row>
				<AgentMessage.Root>
					<AgentMessage.Content />
					<AgentMessage.Actions>
						<AgentMessage.ActionBar>
							<AgentMessage.CopyAction />
						</AgentMessage.ActionBar>
					</AgentMessage.Actions>
				</AgentMessage.Root>
			</Row>,
		);
		expect(screen.getByText("answer")).toBeTruthy();
		expect(screen.getByRole("button", { name: "messageList.copyButton.copy" })).toBeTruthy();

		rerender(
			<Row>
				<AgentMessage.Root>
					<AgentMessage.Content />
				</AgentMessage.Root>
			</Row>,
		);
		expect(screen.getByText("answer")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "messageList.copyButton.copy" })).toBeNull();
	});

	it("labels only a reply that has produced no output with the feed's pending label", () => {
		const template = (
			<AgentMessage.Root>
				<AgentMessage.Header />
			</AgentMessage.Root>
		);
		const waiting = createConversationAgentMessage({ id: "a1", phase: "pending", text: "", blocks: [] });
		const { rerender } = render(
			<Row streaming pendingLabel="团队正在加载" message={waiting}>
				{template}
			</Row>,
		);
		expect(screen.getByText("团队正在加载")).toBeTruthy();

		const answering = createConversationAgentMessage({ id: "a1", phase: "streaming", text: "回答", blocks: [] });
		rerender(
			<Row streaming pendingLabel="团队正在加载" message={answering}>
				{template}
			</Row>,
		);
		expect(screen.queryByText("团队正在加载")).toBeNull();
	});

	it("shows the prediction status only when the feed is predicting", () => {
		const template = (
			<AgentMessage.Root>
				<AgentMessage.Actions>
					<AgentMessage.PredictingStatus />
				</AgentMessage.Actions>
			</AgentMessage.Root>
		);
		const { rerender } = render(<Row>{template}</Row>);
		expect(screen.queryByText("messageList.assistantMessage.predicting")).toBeNull();
		rerender(<Row predicting>{template}</Row>);
		expect(screen.getByText("messageList.assistantMessage.predicting")).toBeTruthy();
	});

	it("总耗时归位至过程摘要栏，折叠态直接透出工具、命令、思考与 Skill/MCP 徽章，且不再渲染重复底部完成行", async () => {
		const store = createStore();
		const richReply = createConversationAgentMessage({
			id: "a-rich",
			text: "最终结论",
			durationSeconds: 43,
			blocks: [
				{ type: "thinking", id: "th-1", text: "分析现有实现" },
				{
					type: "tool_call",
					toolCallId: "tc-1",
					toolName: "bash",
					args: { command: "ls", description: "列出目录" },
					status: "success",
				},
				{
					type: "tool_call",
					toolCallId: "tc-2",
					toolName: "invoke_skill",
					args: { name: "pdf" },
					status: "success",
				},
				{
					type: "tool_call",
					toolCallId: "tc-3",
					toolName: "mcp_github_list_prs",
					args: {},
					status: "success",
				},
				{ type: "text", id: "txt-final", text: "最终结论" },
			],
		});

		render(
			<Provider store={store}>
				<Row message={richReply}>
					<AgentMessage.Root>
						<AgentMessage.Header />
						<AgentMessage.Fold />
						<AgentMessage.Content />
					</AgentMessage.Root>
				</Row>
			</Provider>,
		);

		// 总耗时只出现在过程摘要栏一次，不在消息头重复；命令执行数从工具数中单独剥离
		expect(screen.getAllByText("43秒")).toHaveLength(1);
		expect(screen.getByLabelText("2 个工具").textContent).toBe("2");
		expect(screen.queryByLabelText(/子代理派发/)).toBeNull();
		expect(screen.getByLabelText("1 条命令").textContent).toBe("1");
		expect(screen.getByLabelText("含思考").textContent).toBe("1");
		expect(screen.getByText("技能: pdf")).toBeTruthy();
		expect(screen.getByText("MCP: github")).toBeTruthy();

		// 默认「全折叠显示」模式：折叠按钮处于收起状态
		const foldButton = screen.getByRole("button", { name: /运行完成/ });
		expect(foldButton.getAttribute("aria-expanded")).toBe("false");

		await userEvent.click(foldButton);
		expect(foldButton.getAttribute("aria-expanded")).toBe("true");
		// 不再渲染重复的底部「完成」节点
		expect(screen.queryByText("完成")).toBeNull();
	});

	it("长回复流式放字和滚回时复用已有阶段，工具更新后按新快照渲染", () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { smoothStreaming: false, showThinking: true });
		let reads = 0;
		const process = Array.from({ length: 32 }, (_, index) => [
			{
				type: "tool_call" as const, toolName: "progress", toolCallId: `p${index}`, status: "success" as const,
				args: { get label() { reads++; return `阶段 ${index}`; } },
			},
			{
				type: "tool_call" as const, toolName: "read", toolCallId: `r${index}`, status: "success" as const,
				args: { path: `item${index}.ts` },
			},
		]).flat();
		const view = (blocks: typeof reply.blocks) => (
			<Provider store={store}>
				<Row streaming message={{ ...reply, id: "long-stream", phase: "streaming", blocks }}>
					<AgentMessage.Root><AgentMessage.Fold /><AgentMessage.Content /></AgentMessage.Root>
				</Row>
			</Provider>
		);
		const thinking = { type: "thinking" as const, id: "thought", text: "继续分析" };
		const { rerender } = render(view([...process, thinking]));
		const stage = screen.getByText("阶段 0");
		const initialReads = reads;
		rerender(view([...process, { ...thinking, text: "继续分析调用方" }]));
		expect(screen.getByText("阶段 0")).toBe(stage);
		expect(reads).toBe(initialReads);

		const text = { type: "text" as const, id: "answer", text: "核对结果" };
		rerender(view([...process, text]));
		const beforeText = reads;
		const next = [...process, { ...text, text: "核对结果如下" }];
		rerender(view(next));
		expect(screen.getByText("核对结果如下")).toBeTruthy();
		expect(screen.getByText("阶段 0")).toBe(stage);
		expect(reads).toBe(beforeText);
		rerender(<></>);
		rerender(view(next));
		expect(screen.getByText("阶段 31")).toBeTruthy();
		expect(reads).toBe(beforeText);
		rerender(view([process[0], process[1], { ...process[2], args: { label: "改为重试" } }, ...next.slice(3)]));
		expect(screen.getByText("改为重试")).toBeTruthy();
		expect(screen.queryByText("阶段 1")).toBeNull();
		rerender(<></>);
		store.set(chatDisplayPreferencesAtom, { processDisplayMode: "flat", smoothStreaming: false });
		rerender(view(next));
		expect(screen.queryByText("阶段 0")).toBeNull();
		expect(screen.getByText("核对结果如下")).toBeTruthy();
		rerender(view([...process, { ...text, text: "  " }]));
		expect(screen.queryByText("核对结果如下")).toBeNull();
	});

	it("已完成的长回复滚回视口不重读折叠阶段，展开和同 ID 的新内容仍正确", async () => {
		const store = createStore();
		let reads = 0;
		const message = (count: number) => createConversationAgentMessage({
			id: "long-reply",
			blocks: [
				...Array.from({ length: count }, (_, index) => [
					{
						type: "tool_call" as const, toolName: "progress", toolCallId: `p${index}`, status: "success" as const,
						args: { get label() { reads++; return `检查第 ${index + 1} 项`; } },
					},
					{
						type: "tool_call" as const, toolName: "read", toolCallId: `r${index}`, status: "success" as const,
						args: { path: `item${index}.ts` },
					},
				]).flat(),
				{ type: "text", id: "conclusion", text: `已核对 ${count} 项` },
			],
		});
		const view = (item: typeof reply) => (
			<Provider store={store}>
				<Row message={item}>
					<AgentMessage.Root><AgentMessage.Fold /><AgentMessage.Content /></AgentMessage.Root>
				</Row>
			</Provider>
		);
		const original = message(24);
		const { rerender } = render(view(original));
		expect(screen.getByLabelText("24 个工具").textContent).toBe("24");
		// 标题用于阶段展示与计数，但两者不应各读一遍完整过程。
		const firstReads = reads;
		expect(firstReads).toBeLessThanOrEqual(24);
		rerender(<></>);
		expect(screen.queryByText("已核对 24 项")).toBeNull();
		rerender(view(original));
		expect(screen.getByText("已核对 24 项")).toBeTruthy();
		expect(reads).toBe(firstReads);
		await userEvent.click(screen.getByRole("button", { name: /运行完成/ }));
		expect(screen.getByText("检查第 24 项")).toBeTruthy();
		expect(reads).toBe(firstReads);
		rerender(view(message(2)));
		expect(screen.queryByText("检查第 24 项")).toBeNull();
		expect(screen.getByText("已核对 2 项")).toBeTruthy();
		rerender(<></>);
		store.set(chatDisplayPreferencesAtom, { processDisplayMode: "flat" });
		rerender(view(original));
		expect(screen.getByRole("button", { name: /运行完成/ }).getAttribute("aria-expanded")).toBe("true");
		expect(screen.queryByText("检查第 24 项")).toBeNull();
		expect(screen.getByText("已核对 24 项")).toBeTruthy();
	});

	it("过程显示设为平铺或关键工具优先时，完成后过程区默认保持展开", () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { processDisplayMode: "flat" });
		const messageWithTool = createConversationAgentMessage({
			id: "a-flat",
			text: "回答",
			blocks: [
				{
					type: "tool_call",
					toolCallId: "tc-flat-1",
					toolName: "bash",
					args: { command: "echo ok" },
					status: "success",
				},
				{ type: "text", id: "txt-flat-final", text: "回答" },
			],
		});

		render(
			<Provider store={store}>
				<Row message={messageWithTool}>
					<AgentMessage.Root>
						<AgentMessage.Fold />
						<AgentMessage.Content />
					</AgentMessage.Root>
				</Row>
			</Provider>,
		);

		const foldButton = screen.getByRole("button", { name: /运行完成/ });
		expect(foldButton.getAttribute("aria-expanded")).toBe("true");
	});

	it("执行过程结束并自动折叠时，尾段正文保持原位挂载不重挂，避免平滑流式状态被清零", () => {
		const store = createStore();
		// 放字节奏有单独的测试（agent-message.reveal.test），这里只看完成态切换时的挂载身份。
		store.set(chatDisplayPreferencesAtom, { smoothStreaming: false });
		const blocks = [
			{
				type: "tool_call" as const,
				toolCallId: "tc-stream-1",
				toolName: "read",
				args: { path: "README.md" },
				status: "success" as const,
			},
			{ type: "text" as const, id: "txt-stream-final", text: "最终流式正文内容" },
		];
		const streamingMessage = createConversationAgentMessage({
			id: "a-stream-handoff",
			phase: "streaming",
			text: "最终流式正文内容",
			blocks,
		});
		const completedMessage = createConversationAgentMessage({
			id: "a-stream-handoff",
			phase: "completed",
			text: "最终流式正文内容",
			durationSeconds: 3,
			blocks,
		});

		const { container, rerender } = render(
			<Provider store={store}>
				<Row streaming message={streamingMessage}>
					<AgentMessage.Root>
						<AgentMessage.Fold />
						<AgentMessage.Content />
					</AgentMessage.Root>
				</Row>
			</Provider>,
		);

		const markdownBefore = container.querySelector(".markdown-body");
		expect(markdownBefore).not.toBeNull();

		rerender(
			<Provider store={store}>
				<Row streaming={false} message={completedMessage}>
					<AgentMessage.Root>
						<AgentMessage.Fold />
						<AgentMessage.Content />
					</AgentMessage.Root>
				</Row>
			</Provider>,
		);

		const markdownAfter = container.querySelector(".markdown-body");
		expect(markdownAfter).toBe(markdownBefore);
		expect(screen.getByRole("button", { name: /运行完成/ }).getAttribute("aria-expanded")).toBe("false");
	});
});
