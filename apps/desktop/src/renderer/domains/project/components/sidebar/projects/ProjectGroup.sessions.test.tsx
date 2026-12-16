// @vitest-environment jsdom
import { manageSessionsProjectAtom, type Project } from "@shared/store/atoms";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidebarConversationInfo } from "../../../services/sidebar-conversation-projection";
import { ProjectGroup } from "./ProjectGroup";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, options?: { count?: number }) => (options?.count === undefined ? key : `${key}:${options.count}`),
		i18n: { language: "zh" },
	}),
}));

const CWD = "C:/project";
const PROJECT: Project = { cwd: CWD, name: "Tengen", sessionCount: 45, type: "normal" };
const SESSIONS: SidebarConversationInfo[] = Array.from({ length: 45 }, (_, index) => ({
	kind: "conversation",
	id: `s${index}`,
	path: `C:/sessions/s${index}.jsonl`,
	cwd: CWD,
	firstMessage: `Session ${index}`,
	modifiedAt: 1000 - index,
	createdAt: 1000 - index,
}));
const noop = (): void => {};

afterEach(cleanup);

function renderGroup(activeSessionPath = "") {
	const store = createStore();
	const view = render(
		<Provider store={store}>
			<ProjectGroup
				project={PROJECT}
				scrollParent={null}
				sessions={SESSIONS}
				sessionsLoading={false}
				isExpanded
				activeSessionPath={activeSessionPath}
				activeTeamSessionId=""
				onExpand={noop}
				onCollapse={noop}
				onNavigateProject={noop}
				onNewSession={noop}
				onSelectSession={noop}
				onRenameSession={noop}
			/>
		</Provider>,
	);
	return { store, ...view };
}

const sessionLabels = (): string[] =>
	screen.queryAllByText(/^Session \d+$/).map((element) => element.textContent ?? "");

describe("ProjectGroup 会话分批展开", () => {
	it("分批展开到上限后改为查看全部，项目行与底部都能收起回默认条数", () => {
		const { store } = renderGroup();
		expect(sessionLabels()).toHaveLength(5);
		expect(screen.queryByRole("button", { name: "sidebar.projects.collapseSessions" })).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "sidebar.projects.expandMore:40" }));
		expect(sessionLabels()).toHaveLength(15);
		// 项目行与列表底部各有一个收起入口。
		expect(screen.getAllByRole("button", { name: "sidebar.projects.collapseSessions" })).toHaveLength(2);

		fireEvent.click(screen.getByRole("button", { name: "sidebar.projects.expandMore:30" }));
		fireEvent.click(screen.getByRole("button", { name: "sidebar.projects.expandMore:20" }));
		expect(sessionLabels()).toHaveLength(30);
		expect(screen.queryByRole("button", { name: /sidebar\.projects\.expandMore/ })).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "sidebar.projects.viewAllSessions:45" }));
		expect(store.get(manageSessionsProjectAtom)).toBe(PROJECT);

		const projectRow = screen.getByTitle(CWD);
		fireEvent.click(within(projectRow).getByRole("button", { name: "sidebar.projects.collapseSessions" }));
		expect(sessionLabels()).toHaveLength(5);
		expect(screen.queryByRole("button", { name: "sidebar.projects.collapseSessions" })).toBeNull();
		expect(screen.getByRole("button", { name: "sidebar.projects.expandMore:40" })).toBeDefined();
	});

	it("打开的会话在收起区时只补这一行，不撑开整组", () => {
		renderGroup(SESSIONS[20]?.path);
		expect(sessionLabels()).toEqual(["Session 0", "Session 1", "Session 2", "Session 3", "Session 4", "Session 20"]);
		expect(screen.getByRole("button", { name: "sidebar.projects.expandMore:39" })).toBeDefined();
		expect(screen.queryByRole("button", { name: "sidebar.projects.collapseSessions" })).toBeNull();

		// 展开覆盖到它之后回到原位，不重复出现。
		fireEvent.click(screen.getByRole("button", { name: "sidebar.projects.expandMore:39" }));
		expect(sessionLabels()).toHaveLength(16);
		fireEvent.click(screen.getByRole("button", { name: "sidebar.projects.expandMore:29" }));
		expect(sessionLabels()).toEqual(SESSIONS.slice(0, 25).map((session) => session.firstMessage));
	});
});
