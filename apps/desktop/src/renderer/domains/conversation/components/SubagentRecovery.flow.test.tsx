// @vitest-environment jsdom
import { WorkflowTabPanel } from "@domains/activity-panel/components/WorkflowTabPanel";
import { ActivityTabActivationContextProvider } from "@domains/activity-panel/registry/activation-context";
import { ActivityPanelContextProvider } from "@domains/activity-panel/registry/context";
import { activeSessionAtom, type ChatConversationItem, subagentsBySessionAtom, type SubagentTask } from "@shared/store/atoms";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionViewerPage } from "./SessionViewerPage";

const route = vi.hoisted(() => ({ path: "child.jsonl", origin: "subagent" }));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useParams: () => ({ path: route.path }),
	useSearch: () => ({ origin: route.origin }),
	useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: "zh" } }) }));
vi.mock("@domains/activity-panel/components/ActivityPanel", () => ({ ActivityPanel: () => null }));
vi.mock("react-virtuoso", () => ({
	Virtuoso: ({ data, itemContent }: {
		data: readonly ChatConversationItem[];
		itemContent: (index: number, item: ChatConversationItem) => ReactNode;
	}) => <div>{data.map((item, index) => <div key={item.id}>{itemContent(index, item)}</div>)}</div>,
}));

const child: SubagentTask = {
	id: "child", taskName: "inspect", task: "检查文件", path: "/root/child", agentType: "explorer",
	parentSessionId: "parent", sessionFile: "child.jsonl", status: "failed", generation: 3, startedAt: 1,
};
const resume = "messageList.errorBlock.resume";
const pending = "messageList.errorBlock.resuming";

function setup() {
	const store = createStore();
	store.set(activeSessionAtom, { cwd: "/project", runtimeId: "parent", sessionPath: "parent.jsonl" });
	store.set(subagentsBySessionAtom, new Map([["parent", [child]], ["other", [{ ...child, parentSessionId: "other", sessionFile: "other.jsonl" }]]]));
	vi.stubGlobal("ResizeObserver", class {
		observe() {}
		unobserve() {}
		disconnect() {}
	});
	const recover = vi.fn<(runtimeId: string, childId: string, generation: number) => Promise<void>>();
	const history = ["a", "b"].flatMap((id) => [
		{ type: "message", entryId: `u-${id}`, message: { role: "user", content: `prompt-${id}`, timestamp: 1 } },
		{ type: "error", entryId: `err-${id}`, turnId: id, code: "AI_TRANSPORT_FAILED", origin: "provider", message: `502 error-${id}`, timestamp: "2026-08-13T00:00:00.000Z" },
	]);
	vi.stubGlobal("tengen", {
		skills: { list: async () => [] },
		abilities: { listOpenMarketplaces: async () => ({ abilities: [] }) },
		models: { get: async () => [], fetchRemote: async () => [] }, session: {
		subscribeViewer: async () => () => undefined,
		openViewer: async () => ({ history }),
		resumeSubagentAfterFailure: recover,
	} });
	return { store, recover, history };
}

afterEach(() => {
	cleanup();
	route.origin = "subagent";
	route.path = "child.jsonl";
	vi.unstubAllGlobals();
});

it("面板和查看器共用同一失败代次的恢复状态，只有最新错误可恢复", async () => {
	const { store, recover } = setup();
	let resolve!: () => void;
	recover.mockReturnValueOnce(new Promise<void>((finish) => { resolve = finish; }));
	const workspace = { id: "/project", cwd: "/project", runtimeIds: ["parent", "other"] };
	render(
		<Provider store={store}>
			<section aria-label="panel">
				<ActivityPanelContextProvider value={{ workspace, knowledgeHistory: false }}>
					<ActivityTabActivationContextProvider value={true}><WorkflowTabPanel /></ActivityTabActivationContextProvider>
				</ActivityPanelContextProvider>
			</section>
			<section aria-label="viewer"><SessionViewerPage /></section>
		</Provider>,
	);
	const panel = within(screen.getByRole("region", { name: "panel" }));
	const viewer = within(screen.getByRole("region", { name: "viewer" }));
	const buttons = await panel.findAllByRole("button", { name: resume });
	const viewerButtons = await viewer.findAllByRole("button", { name: resume });
	expect(buttons.map((button) => button.hasAttribute("disabled"))).toEqual([true, false]);
	expect(viewerButtons.map((button) => button.hasAttribute("disabled"))).toEqual([true, false]);
	fireEvent.click(buttons[1]);
	fireEvent.click(viewerButtons[1]);
	expect(screen.getAllByRole("button", { name: pending })).toHaveLength(2);
	await waitFor(() => expect(recover).toHaveBeenCalledExactlyOnceWith("parent", "child", 3));
	await act(async () => {
		store.set(subagentsBySessionAtom, new Map([["parent", [{ ...child, status: "running", retryAttempt: 2 }]]]));
		resolve();
	});
	expect(screen.getAllByRole("button", { name: resume }).every((button) => button.hasAttribute("disabled"))).toBe(true);
	expect(viewer.getByText("subagentCard.retrying")).toBeTruthy();
	act(() => store.set(activeSessionAtom, null));
	expect(viewer.queryByRole("button", { name: resume })).toBeNull();
});

it("面板只恢复当前工作区中选定的子任务，旧记录没有错误卡时仍可通过摘要恢复", async () => {
	const { store, recover, history } = setup();
	history.splice(1);
	const workspace = { id: "team", cwd: "/project", runtimeIds: ["other"] };
	render(
		<Provider store={store}>
			<ActivityPanelContextProvider value={{ workspace, knowledgeHistory: false }}>
				<ActivityTabActivationContextProvider value={true}><WorkflowTabPanel /></ActivityTabActivationContextProvider>
			</ActivityPanelContextProvider>
		</Provider>,
	);
	fireEvent.click(await screen.findByRole("button", { name: resume }));
	await waitFor(() => expect(recover).toHaveBeenCalledExactlyOnceWith("other", "child", 3));
});

it("查看器直接恢复失败时不展示原始异常，允许在原子任务重试", async () => {
	const { store, recover } = setup();
	recover.mockRejectedValueOnce(new Error("SECRET"));
	render(<Provider store={store}><SessionViewerPage /></Provider>);
	const buttons = await screen.findAllByRole("button", { name: resume });
	fireEvent.click(buttons[1]);
	expect((await screen.findByRole("alert")).textContent).toBe("subagentCard.resumeFailed");
	expect(recover).toHaveBeenCalledExactlyOnceWith("parent", "child", 3);
	expect(buttons[1].hasAttribute("disabled")).toBe(false);
	act(() => store.set(subagentsBySessionAtom, new Map()));
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.queryByRole("button", { name: resume })).toBeNull();
});

it.each([["", "child.jsonl"], ["subagent", "other.jsonl"], ["subagent", "unknown.jsonl"]])(
	"查看器不从来源 %s 和未绑定活动任务的文件 %s 推断恢复权限",
	async (origin, path) => {
		route.origin = origin;
		route.path = path;
		const { store } = setup();
		render(<Provider store={store}><SessionViewerPage /></Provider>);
		expect(await screen.findByText("prompt-b")).toBeTruthy();
		expect(screen.queryByRole("button", { name: resume })).toBeNull();
	},
);
