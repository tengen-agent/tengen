// @vitest-environment jsdom
import { WorkflowFooterItems } from "@domains/conversation/session-conversation/WorkflowFooterItems";
import { activityPanelOpenAtom, subagentsBySessionAtom, type SubagentTask } from "@shared/store/atoms";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createInstance } from "i18next";
import { createStore, Provider, useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import chat from "../../../../shared/i18n/locales/zh/chat.json";
import { backgroundTasksTabDefinition } from "../builtins/background-tasks-tab";
import { workflowTabDefinition } from "../builtins/workflow-tab";
import { useWorkflowTabPanelModel } from "../hooks/useWorkflowTabPanelModel";
import { ActivityTabActivationContextProvider } from "../registry/activation-context";
import { ActivityPanelContextProvider } from "../registry/context";
import { WorkflowTabPanel } from "./WorkflowTabPanel";

let destination: unknown;
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useNavigate: () => (route: unknown) => {
		destination = route;
	},
}));
const i18n = createInstance();
beforeAll(async () => {
	await i18n.init({ lng: "zh", resources: { zh: { chat } } });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function task(title: string, file?: string): SubagentTask {
	return {
		id: "same-id",
		taskName: title,
		task: title,
		title,
		path: title,
		parentSessionId: title,
		agentType: "explorer",
		status: "running",
		generation: 0,
		startedAt: 100,
		sessionFile: file,
	};
}
function snapshot(text: string) {
	return { history: [{ type: "message", entryId: "entry", message: { role: "user", content: text, timestamp: 1 } }] };
}
function setup() {
	const store = createStore();
	const workspace = { id: "project", cwd: "project", runtimeIds: ["one", "two"] };
	type Push = (data: ReturnType<typeof snapshot>) => void;
	const watchers = new Map<string, Push>();
	const session = {
		interruptSubagent: async (runtime: string, id: string) => {
			const all = store.get(subagentsBySessionAtom);
			const tasks = all.get(runtime) ?? [];
			store.set(
				subagentsBySessionAtom,
				new Map(all).set(
					runtime,
					tasks.map((child) => (child.id === id ? { ...child, status: "interrupted" } : child)),
				),
			);
			return true;
		},
		subscribeViewer: vi.fn(async (path: string, push: Push) => {
			watchers.set(path, push);
			return () => watchers.delete(path);
		}),
		openViewer: vi.fn(async (path: string) => snapshot(path)),
	};
	vi.stubGlobal("tengen", { session });
	function wrapper({ children }: { children: ReactNode }) {
		return (
			<I18nextProvider i18n={i18n}>
				<Provider store={store}>
					<ActivityPanelContextProvider value={{ workspace, knowledgeHistory: false }}>
						<ActivityTabActivationContextProvider value={true}>{children}</ActivityTabActivationContextProvider>
					</ActivityPanelContextProvider>
				</Provider>
			</I18nextProvider>
		);
	}
	return { store, wrapper, workspace, session, watchers };
}

it("恢复快照使用当时的职责、别名和完整模型键，轮数不取通知代次", () => {
	const { wrapper, store } = setup();
	store.set(
		subagentsBySessionAtom,
		new Map([
			[
				"one",
				[
					{
						...task("历史复核"),
						typeLabel: "代码审查",
						alias: "登录流程",
						modelKey: "service/review",
						thinkingLevel: "high",
						generation: 7,
						resultCount: 2,
						status: "completed",
						endedAt: 6100,
						executionStartedAt: 2100,
					},
				],
			],
		]),
	);
	const { result } = renderHook(() => useWorkflowTabPanelModel(), { wrapper });
	expect(result.current.items[0]).toMatchObject({
		name: "历史复核",
		role: "代码审查 · 登录流程 · service/review · high",
		durationLabel: "4 秒",
		progressLabel: "2 轮结果",
	});
});

it("失败提醒直达子代理标签而非后台任务；同名子代理只停止所选运行时的任务", async () => {
	const { wrapper, store, workspace, watchers } = setup();
	store.set(
		subagentsBySessionAtom,
		new Map([
			["one", [{ ...task("检查"), status: "failed" as const, finalText: "部分结果" }]],
			["two", [{ ...task("测试"), agentType: "workflow" }]],
		]),
	);
	function Host() {
		const meta = workflowTabDefinition.useMeta();
		const background = backgroundTasksTabDefinition.useMeta();
		const open = useAtomValue(activityPanelOpenAtom);
		return (
			<>
				<span>
					{meta?.label}:{meta?.badge}
				</span>
				{background?.label}
				<WorkflowFooterItems workspace={{ ...workspace, runtimeIds: ["one"] }} />
				{open && <WorkflowTabPanel />}
			</>
		);
	}
	render(<Host />, { wrapper });
	expect(screen.getByText("子代理:1")).toBeTruthy();
	expect(screen.queryByText("后台任务")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /检查.*失败/ }));
	expect(screen.getByText("部分结果")).toBeTruthy();
	expect(screen.getAllByRole("button", { name: /检查/ })).toHaveLength(1);
	fireEvent.click(screen.getByRole("button", { name: /测试/ }));
	expect(screen.getByText("子代理会话准备中")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "停止" }));
	expect(screen.getByRole("button", { name: /测试.*已中断/ })).toBeTruthy();
	expect(screen.getByRole("button", { name: /检查.*失败/ })).toBeTruthy();
	expect(watchers.size).toBe(0);
});

it("先显示选择态再读取；推送优先于初始快照，切换后旧消息不能覆盖新记录", async () => {
	const { store, session, wrapper, watchers } = setup();
	store.set(
		subagentsBySessionAtom,
		new Map([
			["one", [task("检查", "first")]],
			["two", [task("测试", "second")]],
		]),
	);
	let resolveInitial!: (data: ReturnType<typeof snapshot>) => void;
	session.openViewer.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				resolveInitial = resolve;
			}),
	);
	const { result, unmount } = renderHook(() => useWorkflowTabPanelModel(), { wrapper });
	expect(result.current.selected?.title).toBe("检查");
	expect(watchers.size).toBe(0);
	await waitFor(() => expect(watchers.has("first")).toBe(true));
	const push = watchers.get("first")!;
	act(() => push(snapshot("更新")));
	await act(async () => resolveInitial(snapshot("旧记录")));
	expect(result.current.transcript.messages[0]).toMatchObject({ text: "更新" });
	act(() => result.current.onSelect(result.current.items[1].id));
	expect(result.current.transcript.messages).toEqual([]);
	expect(watchers.has("first")).toBe(false);
	await waitFor(() => expect(result.current.transcript.messages[0]).toMatchObject({ text: "second" }));
	act(() => push(snapshot("过期推送")));
	expect(result.current.transcript.messages[0]).toMatchObject({ text: "second" });
	unmount();
	expect(watchers.size).toBe(0);
});

it("文件尚未创建时自动重试，其他错误允许手动恢复并打开完整会话", async () => {
	vi.useFakeTimers();
	const { store, session, wrapper } = setup();
	store.set(subagentsBySessionAtom, new Map([["one", [task("检查", "child/session")]]]));
	session.subscribeViewer.mockRejectedValueOnce(new Error("ENOENT")).mockRejectedValueOnce(new Error("EACCES"));
	session.openViewer.mockResolvedValue({ history: [] });
	render(<WorkflowTabPanel />, { wrapper });
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(screen.getByRole("alert").textContent).toContain("无法加载");
	fireEvent.click(screen.getByRole("button", { name: "重试" }));
	await act(async () => vi.advanceTimersByTimeAsync(100));
	fireEvent.click(screen.getByRole("button", { name: /查看子代理/ }));
	expect(destination).toEqual({
		to: "/viewer/$path",
		params: { path: "child%2Fsession" },
		search: { origin: "subagent" },
	});
});
