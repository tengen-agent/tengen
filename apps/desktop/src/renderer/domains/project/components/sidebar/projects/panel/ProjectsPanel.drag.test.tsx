// @vitest-environment jsdom
import project from "@/shared/i18n/locales/en/project.json";
import {
	automationSessionLinksAtom,
	batchProjectsAtom,
	defaultConversationCwdAtom,
	defaultImConversationCwdAtom,
	expandedBatchProjectsAtom,
	expandedProjectsAtom,
	pinnedSessionPathsAtom,
	projectsAtom,
	projectsInitializedAtom,
	renamingSessionPathAtom,
	SIDEBAR_SESSION_MANUAL_ORDER_STORAGE_KEY,
	type SessionInfo,
	sessionsMapAtom,
	sidebarSessionViewAtom,
} from "@shared/store/atoms";
import { INITIAL_SPACES, spacesAtom } from "@shared/store/spaces";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectsPanel } from "./ProjectsPanel";

const DEFAULT_CWD = "/test/conversations";
const IM_CWD = "/test/im-conversations";
const VIEW_STORAGE_KEY = "tengen-sidebar-session-view";

const i18n = createInstance();
await i18n.init({ lng: "en", fallbackLng: "en", resources: { en: { project } } });

vi.mock("@tanstack/react-router", () => ({
	useLocation: () => "/",
	useMatches: () => [{ pathname: "/", params: {} }],
	useNavigate: () => vi.fn(),
}));

function createDataTransfer() {
	const store = new Map<string, string>();
	return {
		dropEffect: "none",
		effectAllowed: "all",
		get types() {
			return Array.from(store.keys());
		},
		setData(type: string, value: string) {
			store.set(type, value);
		},
		getData(type: string) {
			return store.get(type) ?? "";
		},
	};
}

function mockElementRect(element: Element, top: number, height = 32): void {
	vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
		top,
		bottom: top + height,
		left: 0,
		right: 220,
		width: 220,
		height,
		x: 0,
		y: top,
		toJSON: () => ({}),
	});
}

function dragRow(source: Element, target: Element, position: "before" | "after"): void {
	mockElementRect(source, 0, 32);
	mockElementRect(target, 100, 32);
	const clientY = position === "before" ? 105 : 128;
	const dataTransfer = createDataTransfer();
	fireEvent.dragStart(source, { dataTransfer, clientY: 10 });
	fireEvent.dragOver(target, { dataTransfer, clientY });
	fireEvent.drop(target, { dataTransfer, clientY });
	fireEvent.dragEnd(source, { dataTransfer });
}

let projectReorders: (readonly string[])[] = [];
let sessionPinReorders: (readonly string[])[] = [];
const projectReorderMock = async (ordered: readonly string[]) => {
	projectReorders.push(ordered);
};
const sessionPinsReorderMock = async (paths: readonly string[]) => {
	sessionPinReorders.push(paths);
	return {
		pins: paths.map((path, index) => ({ path, pinnedAt: 1000 - index * 10 })),
	};
};

function renderDragPanel() {
	const store = createStore();
	store.set(projectsAtom, [
		{ cwd: DEFAULT_CWD, type: "normal", isDefault: true, sessionCount: 0 },
		{ cwd: "/work/alpha", name: "Alpha Project", type: "normal", sessionCount: 0 },
		{ cwd: "/work/beta", name: "Beta Project", type: "normal", sessionCount: 0 },
		{ cwd: "/work/batch-1", name: "Batch Project", type: "batch", sessionCount: 1 },
		{ cwd: "/work/other-space", name: "Other Space Project", type: "normal", sessionCount: 0 },
	]);
	store.set(spacesAtom, {
		...INITIAL_SPACES,
		spaces: [{ id: "work", name: "Work", icon: { kind: "solar", value: "code" } }],
		projects: { "/work/other-space": "work" },
	});
	store.set(batchProjectsAtom, [
		{
			id: "/work/batch-1",
			name: "Batch Project",
			prompt: "",
			concurrency: 1,
			createdAt: 1,
			updatedAt: 1,
			tasks: [
				{
					id: "bt-1",
					name: "Batch Session 1",
					cwd: "/work/batch-1/t1",
					sourcePath: "/src/1",
					status: "completed",
					sessionPath: "/work/batch-1/s1.jsonl",
					createdAt: 1,
					updatedAt: 20,
				},
				{
					id: "bt-2",
					name: "Batch Session 2",
					cwd: "/work/batch-1/t2",
					sourcePath: "/src/2",
					status: "completed",
					sessionPath: "/work/batch-1/s2.jsonl",
					createdAt: 2,
					updatedAt: 10,
				},
			],
		},
	]);
	store.set(projectsInitializedAtom, true);
	store.set(defaultConversationCwdAtom, DEFAULT_CWD);
	store.set(defaultImConversationCwdAtom, IM_CWD);
	store.set(expandedProjectsAtom, new Set(["/work/alpha"]));
	store.set(expandedBatchProjectsAtom, new Set(["/work/batch-1"]));
	store.set(
		sessionsMapAtom,
		new Map<string, SessionInfo[]>([
			[
				DEFAULT_CWD,
				[
					{ id: "p1", path: `${DEFAULT_CWD}/p1.jsonl`, cwd: DEFAULT_CWD, firstMessage: "Pinned One", modifiedAt: 10 },
					{ id: "p2", path: `${DEFAULT_CWD}/p2.jsonl`, cwd: DEFAULT_CWD, firstMessage: "Pinned Two", modifiedAt: 9 },
					{ id: "u1", path: `${DEFAULT_CWD}/u1.jsonl`, cwd: DEFAULT_CWD, firstMessage: "Chat One", modifiedAt: 30, createdAt: 1 },
					{ id: "u2", path: `${DEFAULT_CWD}/u2.jsonl`, cwd: DEFAULT_CWD, firstMessage: "Chat Two", modifiedAt: 20, createdAt: 2 },
					{ id: "u3", path: `${DEFAULT_CWD}/u3.jsonl`, cwd: DEFAULT_CWD, firstMessage: "Chat Three", modifiedAt: 10, createdAt: 3 },
				],
			],
			[
				IM_CWD,
				[
					{ id: "c1", path: `${IM_CWD}/c1.jsonl`, cwd: IM_CWD, firstMessage: "Claw First", modifiedAt: 30 },
					{ id: "c2", path: `${IM_CWD}/c2.jsonl`, cwd: IM_CWD, firstMessage: "Claw Second", modifiedAt: 20 },
				],
			],
			[
				"/work/alpha",
				[
					{ id: "a1", path: "/work/alpha/a1.jsonl", cwd: "/work/alpha", firstMessage: "Alpha Session 1", modifiedAt: 20 },
					{ id: "a2", path: "/work/alpha/a2.jsonl", cwd: "/work/alpha", firstMessage: "Alpha Session 2", modifiedAt: 10 },
				],
			],
		]),
	);
	store.set(
		pinnedSessionPathsAtom,
		new Map([
			[`${DEFAULT_CWD}/p1.jsonl`, 200],
			[`${DEFAULT_CWD}/p2.jsonl`, 100],
		]),
	);

	const utils = render(
		<I18nextProvider i18n={i18n}>
			<Provider store={store}>
				<ProjectsPanel onOpenSession={vi.fn(async () => {})} />
			</Provider>
		</I18nextProvider>,
	);
	return { ...utils, store };
}

beforeEach(() => {
	projectReorders = [];
	sessionPinReorders = [];
	localStorage.clear();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	const subscribe = () => () => {};
	vi.stubGlobal("tengen", {
		agentTeams: { listSidebarConversations: async () => [] },
		batchTasks: { onTaskEvent: subscribe },
		config: {
			onProjectsChanged: subscribe,
			onShortcutsChanged: subscribe,
			get: async () => ({
				defaultConversationCwd: DEFAULT_CWD,
				projects: [
					{ path: "/work/alpha", name: "Alpha Project" },
					{ path: "/work/beta", name: "Beta Project" },
					{ path: "/work/batch-1", name: "Batch Project" },
					{ path: "/work/other-space", name: "Other Space Project" },
				],
			}),
		},
		conversationTags: { list: async () => ({ tags: [], assignments: {} }), onChanged: subscribe },
		im: { onSessionChanged: subscribe },
		project: {
			readMeta: async (cwd: string) => (cwd === "/work/batch-1" ? { type: "batch" } : null),
			reorder: projectReorderMock,
		},
		session: {
			onSessionsChanged: subscribe,
			listSessions: async (cwd: string): Promise<SessionInfo[]> =>
				cwd === IM_CWD
					? [
							{ id: "c1", path: `${IM_CWD}/c1.jsonl`, cwd: IM_CWD, firstMessage: "Claw First", modifiedAt: 30 },
							{ id: "c2", path: `${IM_CWD}/c2.jsonl`, cwd: IM_CWD, firstMessage: "Claw Second", modifiedAt: 20 },
						]
					: [],
		},
		sessionPins: { reorder: sessionPinsReorderMock },
	});
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.unstubAllGlobals();
});

describe("ProjectsPanel drag-and-drop sorting", () => {
	it("reorders normal and batch projects together and persists visible order while preserving other spaces", async () => {
		const { store } = renderDragPanel();
		await screen.findByRole("button", { name: "Batch Project", expanded: true });

		const projectNames = () =>
			screen
				.getAllByRole("button", { name: /^(Alpha Project|Beta Project|Batch Project)$/ })
				.filter((button) => button.hasAttribute("aria-expanded"))
				.map((button) => button.textContent || document.getElementById(button.getAttribute("aria-labelledby") ?? "")?.textContent);

		expect(projectNames()).toEqual(["Alpha Project", "Beta Project", "Batch Project"]);

		// 拖 Batch Project 到 Alpha Project 上方 -> 批量项目与普通项目可自由混排。
		const batchRow = screen.getByTitle("/work/batch-1");
		const alphaGroup = screen.getByTitle("/work/alpha").closest(".project-group-contain")!;
		dragRow(batchRow, alphaGroup, "before");

		expect(projectNames()).toEqual(["Batch Project", "Alpha Project", "Beta Project"]);
		expect(projectReorders).toEqual([["/work/batch-1", "/work/alpha", "/work/beta"]]);
		// 其他工作空间的项目仍在 projectsAtom 中且未被丢弃。
		expect(store.get(projectsAtom).map((p) => p.cwd)).toContain("/work/other-space");
	});

	it("reorders pinned sessions without leaving updated sort mode and blocks cross-zone drops", async () => {
		const { store } = renderDragPanel();
		await screen.findByRole("button", { name: "Pinned One" });

		const pinnedNames = () =>
			screen.getAllByRole("button", { name: /^(Pinned One|Pinned Two)$/ }).map((btn) => btn.textContent);
		expect(pinnedNames()).toEqual(["Pinned One", "Pinned Two"]);

		// 跨区（把置顶会话拖到未置顶会话上）：严格拒绝。
		const pinnedOneRow = screen.getByRole("button", { name: "Pinned One" }).closest(".group\\/session-row")!;
		const chatOneRow = screen.getByRole("button", { name: "Chat One" }).closest(".group\\/session-row")!;
		dragRow(pinnedOneRow, chatOneRow, "before");
		expect(sessionPinReorders).toEqual([]);
		expect(store.get(sidebarSessionViewAtom).sort).toBe("updated");

		// 同区（把 Pinned Two 拖到 Pinned One 上方）：仅调 sessionPins.reorder，不改变 sort 模式。
		const pinnedTwoRow = screen.getByRole("button", { name: "Pinned Two" }).closest(".group\\/session-row")!;
		dragRow(pinnedTwoRow, pinnedOneRow, "before");

		expect(sessionPinReorders).toEqual([[`${DEFAULT_CWD}/p2.jsonl`, `${DEFAULT_CWD}/p1.jsonl`]]);
		await waitFor(() => expect(pinnedNames()).toEqual(["Pinned Two", "Pinned One"]));
		expect(store.get(sidebarSessionViewAtom).sort).toBe("updated");
	});

	it("switches to manual sort on first unpinned drag, persists to localStorage, and restores after switching sort modes", async () => {
		const { store } = renderDragPanel();
		await screen.findByRole("button", { name: "Chat One" });

		const chatNames = () =>
			screen.getAllByRole("button", { name: /^Chat (One|Two|Three)$/ }).map((btn) => btn.textContent);
		expect(chatNames()).toEqual(["Chat One", "Chat Two", "Chat Three"]);

		const chatThreeRow = screen.getByRole("button", { name: "Chat Three" }).closest(".group\\/session-row")!;
		const chatOneRow = screen.getByRole("button", { name: "Chat One" }).closest(".group\\/session-row")!;
		dragRow(chatThreeRow, chatOneRow, "before");

		await waitFor(() => expect(chatNames()).toEqual(["Chat Three", "Chat One", "Chat Two"]));
		expect(store.get(sidebarSessionViewAtom).sort).toBe("manual");
		expect(JSON.parse(localStorage.getItem(VIEW_STORAGE_KEY) as string)).toMatchObject({ sort: "manual" });
		expect(JSON.parse(localStorage.getItem(SIDEBAR_SESSION_MANUAL_ORDER_STORAGE_KEY) as string)).toMatchObject({
			schemaVersion: 1,
			orders: {
				default: [
					`conversation:${DEFAULT_CWD}/u3.jsonl`,
					`conversation:${DEFAULT_CWD}/u1.jsonl`,
					`conversation:${DEFAULT_CWD}/u2.jsonl`,
				],
			},
		});

		// 切到创建时间，再通过视图菜单切回手动排序 -> 恢复保存的手动顺序。
		fireEvent.click(screen.getByRole("button", { name: "View options" }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Sort by" }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Created" }));
		await waitFor(() => expect(chatNames()).toEqual(["Chat Three", "Chat Two", "Chat One"]));

		fireEvent.click(screen.getByRole("button", { name: "View options" }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Sort by" }));
		fireEvent.click(screen.getByRole("menuitem", { name: "Manual" }));
		await waitFor(() => expect(chatNames()).toEqual(["Chat Three", "Chat One", "Chat Two"]));
	});

	it("reorders sessions inside normal projects, batch projects, and Claw filter independently without cross-scope bleed", async () => {
		const { store } = renderDragPanel();
		await screen.findByRole("button", { name: "Alpha Session 1" });
		await screen.findByRole("button", { name: "Batch Session 1" });

		// 跨作用域：把 Alpha 的会话拖到默认对话上 -> 忽略，不切排序模式。
		const alpha2Row = screen.getByRole("button", { name: "Alpha Session 2" }).closest(".group\\/session-row")!;
		const chat1Row = screen.getByRole("button", { name: "Chat One" }).closest(".group\\/session-row")!;
		dragRow(alpha2Row, chat1Row, "before");
		expect(store.get(sidebarSessionViewAtom).sort).toBe("updated");

		// 项目内会话重排。
		const alpha1Row = screen.getByRole("button", { name: "Alpha Session 1" }).closest(".group\\/session-row")!;
		dragRow(alpha2Row, alpha1Row, "before");
		await waitFor(() =>
			expect(
				screen.getAllByRole("button", { name: /^Alpha Session [12]$/ }).map((btn) => btn.textContent),
			).toEqual(["Alpha Session 2", "Alpha Session 1"]),
		);

		// 批量任务项目内会话重排。
		const batch2Row = screen.getByRole("button", { name: "Batch Session 2" }).closest(".group\\/session-row")!;
		const batch1Row = screen.getByRole("button", { name: "Batch Session 1" }).closest(".group\\/session-row")!;
		dragRow(batch2Row, batch1Row, "before");
		await waitFor(() =>
			expect(
				screen.getAllByRole("button", { name: /^Batch Session [12]$/ }).map((btn) => btn.textContent),
			).toEqual(["Batch Session 2", "Batch Session 1"]),
		);

		// 切到 Claw 档并拖动排序（独立于 default 作用域）。
		fireEvent.click(screen.getByRole("button", { name: "Chat", expanded: false }));
		fireEvent.click(screen.getByRole("button", { name: "Claw" }));
		await screen.findByRole("button", { name: "Claw First" });

		const claw2Row = screen.getByRole("button", { name: "Claw Second" }).closest(".group\\/session-row")!;
		const claw1Row = screen.getByRole("button", { name: "Claw First" }).closest(".group\\/session-row")!;
		dragRow(claw2Row, claw1Row, "before");
		await waitFor(() =>
			expect(
				screen.getAllByRole("button", { name: /^Claw (First|Second)$/ }).map((btn) => btn.textContent),
			).toEqual(["Claw Second", "Claw First"]),
		);
	});

	it("disables dragging on renaming sessions and nested automation group items", async () => {
		const { store } = renderDragPanel();
		act(() => {
			store.set(renamingSessionPathAtom, `${DEFAULT_CWD}/u1.jsonl`);
			store.set(
				automationSessionLinksAtom,
				new Map([
					[
						`${DEFAULT_CWD}/u2.jsonl`,
						{
							sessionPath: `${DEFAULT_CWD}/u2.jsonl`,
							taskId: "auto-1",
							taskName: "Daily Digest",
							mode: "new-session",
						},
					],
					[
						`${DEFAULT_CWD}/u3.jsonl`,
						{
							sessionPath: `${DEFAULT_CWD}/u3.jsonl`,
							taskId: "auto-1",
							taskName: "Daily Digest",
							mode: "new-session",
						},
					],
				]),
			);
		});

		await screen.findByDisplayValue("Chat One");
		const renamingRow = screen.getByDisplayValue("Chat One").closest(".group\\/session-row")!;
		expect(renamingRow.getAttribute("draggable")).toBeNull();

		// 自动化组组头可拖动，点开展开后的嵌套子行不可拖动。
		const groupHeadBtn = screen.getByRole("button", { name: /Daily Digest/ });
		expect(groupHeadBtn.closest(".group\\/session-row")?.getAttribute("draggable")).toBe("true");
		fireEvent.click(groupHeadBtn);
		const nestedRow = (await screen.findByRole("button", { name: "Chat Two" })).closest(".group\\/session-row")!;
		expect(nestedRow.getAttribute("draggable")).toBeNull();
	});
});
