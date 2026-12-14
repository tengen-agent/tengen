// @vitest-environment jsdom
import { RendererMarkdownScope } from "@shared/components/RendererMarkdownScope";
import { createConversationAgentMessage } from "@shared/conversation";
import {
	activeSessionAtom,
	activityPanelOpenAtom,
	activityPanelTabByProjectAtom,
	hiddenActivityTabsAtom,
	subagentsBySessionAtom,
	selectedSubagentByWorkspaceAtom,
	subagentKey,
	type SubagentTask,
	type ToolCallBlock,
} from "@shared/store/atoms";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, expect, it } from "vitest";
import chat from "../../../../../shared/i18n/locales/zh/chat.json";
import { AgentMessage, AgentMessageProvider } from "../../conversation-view/agent-message";
import { groupBlocksForWork } from "./progressGroupModel";
import { SubagentCardsScope } from "./SubagentCardsScope";

const i18n = createInstance();
beforeAll(async () => {
	await i18n.init({ lng: "zh", resources: { zh: { chat } } });
});
afterEach(cleanup);
function call(id: string, toolName = "spawn_agent"): ToolCallBlock {
	return { type: "tool_call", toolCallId: id, toolName, args: { description: id }, status: "success" };
}
function child(id: string, title: string): SubagentTask {
	return {
		id,
		title,
		taskName: id,
		path: `/root/${id}`,
		agentType: "explorer",
		status: "running",
		task: title,
		parentSessionId: "parent",
		originToolCallId: id,
		startedAt: Date.now() - 4500,
		generation: 0,
	};
}
function setup(blocks: ToolCallBlock[], children: SubagentTask[], finished = false, exportMode = false) {
	const store = createStore();
	store.set(activeSessionAtom, { runtimeId: "parent", cwd: "/project", sessionPath: "parent.jsonl" });
	store.set(hiddenActivityTabsAtom, new Map([["/project", ["workflow"]]]));
	store.set(subagentsBySessionAtom, new Map([["parent", children]]));
	const message = createConversationAgentMessage({
		id: "reply",
		text: "",
		blocks: finished ? [...blocks, { type: "text", id: "answer", text: "回答" }] : blocks,
	});
	render(
		<I18nextProvider i18n={i18n}>
			<Provider store={store}>
				<RendererMarkdownScope
					value={{
						theme: "light",
						labels: { copy: "复制", copied: "已复制" },
						getFileIconClass: () => "",
						onOpenFile: () => undefined,
						onOpenUrl: () => undefined,
					}}
				>
					<SubagentCardsScope sessionId="parent">
						<AgentMessageProvider input={{ message, isTail: true, isStreaming: !finished, exportMode }}>
							<AgentMessage.Content />
						</AgentMessageProvider>
					</SubagentCardsScope>
				</RendererMarkdownScope>
			</Provider>
		</I18nextProvider>,
	);
	return store;
}

it("普通会话连续派发后直接打开尚未落盘的子代理，恢复已隐藏的标签", () => {
	const tasks = [child("a", "检查实现"), { ...child("b", "补充测试"), status: "queued" as const }];
	const store = setup([call("a"), call("b")], tasks);
	expect(screen.getByText("检查实现")).toBeTruthy();
	expect(store.get(activityPanelOpenAtom)).toBe(false);
	fireEvent.click(screen.getByRole("button", { name: /补充测试/ }));
	expect(store.get(activityPanelOpenAtom)).toBe(true);
	expect(store.get(selectedSubagentByWorkspaceAtom).get("/project")).toBe(subagentKey("parent", "b"));
	expect(store.get(activityPanelTabByProjectAtom).get("/project")).toBe("workflow");
	expect(store.get(hiddenActivityTabsAtom).get("/project")).toEqual([]);
	act(() =>
		store.set(
			subagentsBySessionAtom,
			new Map([
				[
					"parent",
					tasks.map((task) => ({
						...task,
						status: "completed" as const,
						finalText: `${task.title}完成`,
						endedAt: Date.now(),
					})),
				],
			]),
		),
	);
	expect(screen.queryByText("补充测试")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
	expect(screen.getByText("补充测试完成")).toBeTruthy();
});

it("父会话收起过程后仍显示批量派发的失败和运行中成员", () => {
	setup(
		[call("batch", "dispatch_workflows")],
		[
			{ ...child("a", "检查失败项"), originToolCallId: "batch", status: "failed", errorMessage: "timeout" },
			{ ...child("b", "测试进行中"), originToolCallId: "batch", todoProgress: { done: 1, total: 3 } },
		],
		true,
	);
	expect(screen.getByText("检查失败项")).toBeTruthy();
	expect(screen.getByText(/1\/3/)).toBeTruthy();
});

it("派发成功不代表执行结束，迟到的快照按调用关联，继续执行复用原任务", () => {
	const store = setup([call("a"), { ...call("b"), status: "error" }], [
		{ ...child("old", "检查旧任务"), originToolCallId: undefined },
	]);
	expect(screen.getByText("已派发")).toBeTruthy();
	expect(screen.getByText("派发失败")).toBeTruthy();
	expect(screen.queryByText("检查旧任务")).toBeNull();
	const task = child("a", "检查实现");
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [task]]])));
	expect(screen.getByText("运行中")).toBeTruthy();
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [{ ...task, status: "interrupted" as const }]]])));
	expect(screen.getByText("已中断")).toBeTruthy();
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [{ ...task, generation: 1 }]]])));
	expect(screen.getByText("运行中")).toBeTruthy();
	expect(screen.getAllByRole("button", { name: /检查实现/ })).toHaveLength(1);
});

it("导出只保留静态派发摘要，不提供打开面板或详情的控件", () => {
	setup([call("检查历史")], [], true, true);
	expect(screen.getByText("检查历史")).toBeTruthy();
	expect(screen.queryByRole("button", { hidden: true })).toBeNull();
});

it.each(["flat", "key_tools", "collapsed"] as const)("%s 仅合并同一阶段的连续派发", (mode) => {
	const segments = groupBlocksForWork(
		[call("a"), call("b"), call("p", "progress"), call("c"), call("d", "read"), call("e")],
		new Set(),
		false,
		new Set(),
		{ mode },
	);
	expect(segments.map((segment) => segment.type)).toEqual(["dispatch", "dispatch", "single", "dispatch"]);
});
