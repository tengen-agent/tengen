// @vitest-environment jsdom
import {
	activeSessionAtom,
	activityPanelOpenAtom,
	subagentsBySessionAtom,
	todoItemsBySessionAtom,
} from "@shared/store/atoms";
import type { TodoItem } from "@shared/store/todo-atoms";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionViewerPage } from "./SessionViewerPage";

const route = vi.hoisted(() => ({ path: "first", navigate: vi.fn() }));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useNavigate: () => route.navigate,
	useParams: () => ({ path: route.path }),
	useSearch: () => ({ origin: "subagent" }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("./TranscriptConversation", () => ({ TranscriptConversation: () => null }));
vi.mock("./ChatExportHost", () => ({ ChatExportHost: () => null }));
vi.mock("@domains/activity-panel/components/file-tab/FileTabContent", () => ({ FileTabContent: () => null }));
vi.mock("motion/react", () => ({
	AnimatePresence: ({ children }: { children: ReactNode }) => children,
	LayoutGroup: ({ children }: { children: ReactNode }) => children,
	motion: new Proxy({}, { get: () => ({ children }: { children: ReactNode }) => <div>{children}</div> }),
	useReducedMotion: () => true,
}));

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("子会话侧栏只展示所查看文件的待办，切换和清空时不回退到父会话", async () => {
	vi.stubGlobal("ResizeObserver", class {
		observe() {}
		unobserve() {}
		disconnect() {}
	});
	// jsdom 默认宽度为 0，实际标签会被收入溢出菜单，只剩隐藏的测量节点。
	vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(640);
	const store = createStore();
	store.set(activeSessionAtom, { cwd: "/work", runtimeId: "parent", sessionPath: "/parent" });
	store.set(activityPanelOpenAtom, true);
	store.set(todoItemsBySessionAtom, new Map([["parent", [{ id: 1, content: "父任务", status: "pending" }]]]));
	store.set(subagentsBySessionAtom, new Map([["parent", [{
		id: "child", taskName: "child", task: "子任务", path: "/root/child", agentType: "tester",
		parentSessionId: "parent", status: "running", generation: 0, startedAt: 1,
	}]]]));
	const snapshot = (content?: string) => ({
		history: [],
		todoItems: content ? [{ id: 1, content, status: "pending" } satisfies TodoItem] : undefined,
	});
	type Snapshot = ReturnType<typeof snapshot>;
	const listeners = new Map<string, (snapshot: Snapshot) => void>();
	let finish!: (data: Snapshot) => void;
	const session = {
		openViewer: async (path: string) => path === "first" ? new Promise<Snapshot>((resolve) => { finish = resolve; }) : snapshot(),
		subscribeViewer: async (path: string, push: (snapshot: Snapshot) => void) => {
			listeners.set(path, push);
			return () => listeners.delete(path);
		},
	};
	vi.stubGlobal("tengen", { session });
	const page = () => (
		<Provider store={store}>
			<SessionViewerPage />
		</Provider>
	);
	const view = render(page());
	expect(screen.getByRole("tab", { name: "browser.tab" })).toBeTruthy();
	expect(screen.queryByText("activityPanel.tabs.todo")).toBeNull();
	expect(screen.queryByText("activityPanel.tabs.workflow")).toBeNull();
	expect(listeners.size).toBe(0);
	await waitFor(() => expect(listeners.has("first")).toBe(true));
	const first = listeners.get("first")!;
	act(() => first(snapshot("检查子会话")));
	await act(async () => finish(snapshot("旧待办")));
	await userEvent.click(await screen.findByRole("tab", { name: /activityPanel.tabs.todo/ }));
	expect(await screen.findByText("检查子会话")).toBeTruthy();
	expect(screen.queryByText("父任务")).toBeNull();
	expect(screen.queryByText("旧待办")).toBeNull();
	route.path = "second";
	view.rerender(page());
	expect(screen.queryByText("检查子会话")).toBeNull();
	await waitFor(() => expect(listeners.has("second")).toBe(true));
	act(() => first(snapshot("上次会话迟到的待办")));
	expect(screen.queryByText("activityPanel.tabs.todo")).toBeNull();
	act(() => listeners.get("second")!(snapshot("第二项")));
	expect(screen.getByRole("tab", { name: /activityPanel.tabs.todo/ })).toBeTruthy();
	act(() => listeners.get("second")!(snapshot()));
	expect(screen.queryByText("activityPanel.tabs.todo")).toBeNull();
	expect(screen.queryByText("activityPanel.tabs.workflow")).toBeNull();
	view.unmount();
	expect(listeners.size).toBe(0);
	expect(store.get(todoItemsBySessionAtom).get("parent")?.[0].content).toBe("父任务");
});
