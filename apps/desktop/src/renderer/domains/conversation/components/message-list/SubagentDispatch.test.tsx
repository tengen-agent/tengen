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
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import chat from "../../../../../shared/i18n/locales/zh/chat.json";
import { AgentMessage, AgentMessageProvider } from "../../conversation-view/agent-message";
import { groupBlocksForWork } from "./progressGroupModel";
import { SubagentCardsScope } from "./SubagentCardsScope";

const i18n = createInstance();
beforeAll(async () => {
	await i18n.init({ lng: "zh", resources: { zh: { chat } } });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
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
							{!exportMode && <AgentMessage.Fold />}
							<AgentMessage.Content />
						</AgentMessageProvider>
					</SubagentCardsScope>
				</RendererMarkdownScope>
			</Provider>
		</I18nextProvider>,
	);
	return store;
}

it("主控批派只创建一组，追加和读取不重复绘制，显示实际模型和成功轮数", () => {
	const master = (action: string): ToolCallBlock => ({
		...call(action, "subagent_master"),
		args: { action, description: action },
	});
	const review = {
		...child("one", "复核并发池"),
		originToolCallId: "dispatch",
		agentType: "reviewer",
		typeLabel: "审查",
		alias: "队列复核",
		modelKey: "provider/review-model",
		thinkingLevel: "high",
		generation: 5,
		resultCount: 2,
		queuedCount: 1,
	};
	const queued = {
		...child("two", "运行验证"),
		originToolCallId: "dispatch",
		status: "queued" as const,
		modelKey: "provider/next-model",
	};
	const store = setup([master("dispatch"), master("append"), master("result")], [review, queued]);
	expect(screen.getAllByText("派发详情")).toHaveLength(1);
	expect(screen.getByLabelText("1 次子代理派发").textContent).toBe("1");
	expect(screen.getByText("主会话")).toBeTruthy();
	expect(screen.getByText("审查 · 队列复核")).toBeTruthy();
	expect(screen.getByText("review-model · high").title).toContain("provider/review-model");
	expect(screen.getByText("计划：next-model")).toBeTruthy();
	expect(screen.getByText("2 轮结果")).toBeTruthy();
	expect(screen.getByText("待执行 1 项")).toBeTruthy();
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [{ ...review, title: "追加核查" }, queued]]])));
	expect(screen.queryByText("复核并发池")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /队列复核.*追加核查/ }));
	expect(store.get(selectedSubagentByWorkspaceAtom).get("/project")).toBe(subagentKey("parent", "one"));
});

it("已完成的历史批次只计算墙钟耗时，展开后区分排队和执行", () => {
	const done = {
		...child("task", "检查历史"),
		generation: 1,
		status: "completed" as const,
		startedAt: 1000,
		executionStartedAt: 4000,
		endedAt: 11000,
	};
	setup(
		[call("task", "dispatch_workflows")],
		[done, { ...done, id: "other", title: "另一项", startedAt: 2000, executionStartedAt: 2000, endedAt: 6000 }],
	);
	expect(screen.getByText("10 秒")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
	expect(screen.getByText("7 秒")).toBeTruthy();
	expect(screen.getByText("排队 3 秒")).toBeTruthy();
});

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
	expect(screen.getByLabelText("2 次子代理派发").textContent).toBe("2");
});

it("失败原因直接可见，追加失败保留此前的结果，重新运行不显示旧失败", () => {
	const task = child("a", "检查实现");
	const store = setup([call("a")], [task]);
	const failed = { ...task, status: "failed" as const, generation: 1, errorMessage: "读取配置失败 Bearer secret" };
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [failed]]])));
	const reason = screen.getByText(/读取配置失败/);
	expect(reason.textContent).not.toContain("secret");
	expect(reason.title).not.toContain("secret");
	expect(screen.getByRole("button", { name: /检查实现.*读取配置失败/ }).getAttribute("aria-label")).not.toContain("secret");
	const retry = { ...failed, generation: 3, resultCount: 1, errorCode: "SESSION_BUSY", errorMessage: "[object Object]" };
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [retry]]])));
	expect(screen.getByText("续做失败")).toBeTruthy();
	expect(screen.getByText(/上一轮会话尚未结束/)).toBeTruthy();
	expect(screen.getByText("已保留 1 轮结果")).toBeTruthy();
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [{ ...retry, status: "running" as const }]]])));
	expect(screen.queryByText(/上一轮会话尚未结束/)).toBeNull();
	expect(screen.getByText("1 轮结果")).toBeTruthy();
});

it("主会话恢复失败子任务前先显示等待，重复点击不重新派发；拒绝后可以再次恢复", async () => {
	const failed = { ...child("a", "检查实现"), sessionFile: "a.jsonl", status: "failed" as const, generation: 2 };
	const store = setup([call("a")], [failed]);
	const requests: [string, string, number][] = [];
	vi.stubGlobal("tengen", {
		session: {
			async resumeSubagentAfterFailure(runtimeId: string, id: string, generation: number) {
				requests.push([runtimeId, id, generation]);
				if (requests.length === 1) throw new Error("SECRET");
				const running = { ...failed, id, status: "running" as const, retryAttempt: 1 };
				store.set(subagentsBySessionAtom, new Map([[runtimeId, [running]]]));
			},
		},
	});
	const button = screen.getByRole("button", { name: "恢复" });
	fireEvent.click(button);
	fireEvent.click(button);
	expect(screen.getByRole("button", { name: "正在恢复…" }).hasAttribute("disabled")).toBe(true);
	expect(requests).toEqual([]);
	expect((await screen.findByRole("alert")).textContent).toBe("未能恢复子代理，请重试。");
	expect(requests).toEqual([["parent", "a", 2]]);
	expect(store.get(activityPanelOpenAtom)).toBe(false);
	fireEvent.click(screen.getByRole("button", { name: "恢复" }));
	expect(await screen.findByText("正在自动重试（第 1 次）")).toBeTruthy();
	expect(requests).toEqual([["parent", "a", 2], ["parent", "a", 2]]);
	expect(screen.queryByRole("button", { name: "恢复" })).toBeNull();
});

it("绘制期间失败代次被替换或原任务不再可用时不启动恢复", async () => {
	vi.useFakeTimers();
	const admitted: number[] = [];
	vi.stubGlobal("tengen", {
		session: {
			async resumeSubagentAfterFailure(_runtimeId: string, _id: string, generation: number) {
				admitted.push(generation);
			},
		},
	});
	const failed = { ...child("a", "检查实现"), sessionFile: "a.jsonl", status: "failed" as const, generation: 2 };
	const store = setup([call("a")], [failed]);
	fireEvent.click(screen.getByRole("button", { name: "恢复" }));
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [{ ...failed, generation: 3 }]]])));
	await act(async () => vi.advanceTimersByTimeAsync(100));
	expect(admitted).toEqual([]);
	act(() => store.set(subagentsBySessionAtom, new Map([["parent", [{ ...failed, sessionFile: undefined }]]])));
	expect(screen.getByRole("button", { name: "恢复" }).hasAttribute("disabled")).toBe(true);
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
	expect(screen.getByLabelText("1 次子代理派发").textContent).toBe("1");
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
