// @vitest-environment jsdom
import {
	clearCurrentSessionInputDraft,
	inputValueAtom,
	persistCurrentSessionInputDraft,
	type Project,
	switchSessionInputDraftScope,
	teamSessionDraftMapAtom,
} from "@shared/store/atoms";
import { act, cleanup, render, within } from "@testing-library/react";
import { createInstance } from "i18next";
import { getDefaultStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import projectZh from "@/shared/i18n/locales/zh/project.json";
import { reuseUnchangedSessionViews } from "../../../../hooks/stableSessionViews";
import type { SidebarConversationInfo } from "../../../../services/sidebar-conversation-projection";
import { ProjectGroup } from "../ProjectGroup";
import { DefaultSessionList } from "./DefaultSessionList";

const i18n = createInstance();
await i18n.init({ lng: "zh", fallbackLng: "zh", resources: { zh: { project: projectZh } } });

const PROJECT_CWD = "/workspace/tengen";
const SESSION_A: SidebarConversationInfo = {
	kind: "conversation",
	id: "session-a",
	path: `${PROJECT_CWD}/session-a.jsonl`,
	cwd: PROJECT_CWD,
	name: "Tengen Release via Gh",
	firstMessage: "Tengen Release via Gh",
	modifiedAt: 20,
};
const SESSION_B: SidebarConversationInfo = {
	kind: "conversation",
	id: "session-b",
	path: `${PROJECT_CWD}/session-b.jsonl`,
	cwd: PROJECT_CWD,
	name: "GitHub Actions Workflow Fix",
	firstMessage: "GitHub Actions Workflow Fix",
	modifiedAt: 10,
};
const TEAM_SESSION: SidebarConversationInfo = {
	kind: "agent-team",
	id: "team-session-1",
	path: `${PROJECT_CWD}/team-session-1.jsonl`,
	cwd: PROJECT_CWD,
	firstMessage: "Release Review Team",
	modifiedAt: 5,
	teamId: "team-1",
	teamSessionId: "team-session-1",
	memberAvatarUrls: [],
	sessionTitle: "Release Review Team",
};
const PROJECT: Project = {
	cwd: PROJECT_CWD,
	name: "tengen",
	type: "normal",
	sessionCount: 3,
};

function resetDrafts(): void {
	const store = getDefaultStore();
	store.set(teamSessionDraftMapAtom, {});
	for (const path of [SESSION_A.path, SESSION_B.path]) {
		switchSessionInputDraftScope(path);
		clearCurrentSessionInputDraft();
	}
	switchSessionInputDraftScope(null);
}

afterEach(() => {
	cleanup();
	resetDrafts();
});

describe("Sidebar session draft indicator user flows", () => {
	it("shows a draft icon on an inactive project session after switching away and removes it once cleared", () => {
		const store = getDefaultStore();
		const renderGroup = (activeSessionPath: string, activeTeamSessionId = "") => (
			<Provider store={store}>
				<I18nextProvider i18n={i18n}>
					<ProjectGroup
						activeSessionPath={activeSessionPath}
						activeTeamSessionId={activeTeamSessionId}
						isExpanded
						onCollapse={vi.fn()}
						onExpand={vi.fn()}
						onNavigateProject={vi.fn()}
						onNewSession={vi.fn()}
						onRenameSession={vi.fn()}
						onSelectSession={vi.fn()}
						project={PROJECT}
						scrollParent={null}
						sessions={[SESSION_A, SESSION_B, TEAM_SESSION]}
						sessionsLoading={false}
					/>
				</I18nextProvider>
			</Provider>
		);

		// 1. 用户在会话 A 输入栏编写内容期间，A 是当前会话，不显示草稿图标。
		switchSessionInputDraftScope(SESSION_A.path);
		store.set(inputValueAtom, "发布说明草稿");
		const view = render(renderGroup(SESSION_A.path));
		const rowA = () => view.getByRole("button", { name: /Tengen Release via Gh/ });
		const rowB = () => view.getByRole("button", { name: /GitHub Actions Workflow Fix/ });
		expect(within(rowA()).queryByRole("img", { name: "草稿" })).toBeNull();
		expect(within(rowB()).queryByRole("img", { name: "草稿" })).toBeNull();

		// 2. 切到会话 B 后，A 的草稿落盘并在侧边栏 A 旁显示「草稿」小图标。
		act(() => {
			switchSessionInputDraftScope(SESSION_B.path);
		});
		view.rerender(renderGroup(SESSION_B.path));
		expect(within(rowA()).getByRole("img", { name: "草稿" }).getAttribute("title")).toBe("草稿");
		expect(within(rowB()).queryByRole("img", { name: "草稿" })).toBeNull();

		// 3. 切回会话 A 时隐藏草稿图标并恢复输入内容；清空后切走不再提示草稿。
		act(() => {
			switchSessionInputDraftScope(SESSION_A.path);
		});
		view.rerender(renderGroup(SESSION_A.path));
		expect(store.get(inputValueAtom)).toBe("发布说明草稿");
		expect(within(rowA()).queryByRole("img", { name: "草稿" })).toBeNull();

		act(() => {
			store.set(inputValueAtom, "   ");
			switchSessionInputDraftScope(SESSION_B.path);
		});
		view.rerender(renderGroup(SESSION_B.path));
		expect(within(rowA()).queryByRole("img", { name: "草稿" })).toBeNull();
	});

	it("shows draft icons in DefaultSessionList for both regular sessions and team sessions when switching between them", () => {
		const store = getDefaultStore();
		const renderList = (activeSessionPath: string, activeTeamSessionId = "") => (
			<Provider store={store}>
				<I18nextProvider i18n={i18n}>
					<DefaultSessionList
						activeSessionPath={activeSessionPath}
						activeTeamSessionId={activeTeamSessionId}
						cwd={PROJECT_CWD}
						filter="conversation"
						loading={false}
						onRenameSession={vi.fn()}
						onSelectSession={vi.fn()}
						scrollParent={null}
						sessions={[SESSION_A, TEAM_SESSION]}
					/>
				</I18nextProvider>
			</Provider>
		);

		// 1. 普通会话 A 有未发送输入，切去团队会话前落盘草稿，A 立刻出现草稿图标。
		switchSessionInputDraftScope(SESSION_A.path);
		store.set(inputValueAtom, "稍后再发的追问");
		const view = render(renderList(SESSION_A.path));
		const rowA = () => view.getByRole("button", { name: /Tengen Release via Gh/ });
		const rowTeam = () => view.getByRole("button", { name: /Release Review Team/ });

		act(() => {
			persistCurrentSessionInputDraft();
		});
		view.rerender(renderList("", TEAM_SESSION.teamSessionId));
		expect(within(rowA()).getByRole("img", { name: "草稿" })).toBeTruthy();
		expect(within(rowTeam()).queryByRole("img", { name: "草稿" })).toBeNull();

		// 2. 在团队会话里输入草稿期间不显示图标，切回普通会话 A 后团队会话旁显示草稿图标。
		act(() => {
			store.set(teamSessionDraftMapAtom, { [TEAM_SESSION.teamSessionId]: "@researcher check logs" });
		});
		expect(within(rowTeam()).queryByRole("img", { name: "草稿" })).toBeNull();

		view.rerender(renderList(SESSION_A.path, ""));
		expect(within(rowA()).queryByRole("img", { name: "草稿" })).toBeNull();
		expect(within(rowTeam()).getByRole("img", { name: "草稿" })).toBeTruthy();
	});

	it("invalidates only the cached row whose hasDraft flag changed", () => {
		const cache = new Map();
		const baseA = {
			key: "conversation:/a",
			path: "/a",
			label: "A",
			active: false,
			renaming: false,
			running: false,
			scheduled: false,
			pinned: false,
			hasDraft: false,
			session: SESSION_A,
		};
		const baseB = {
			key: "conversation:/b",
			path: "/b",
			label: "B",
			active: false,
			renaming: false,
			running: false,
			scheduled: false,
			pinned: false,
			hasDraft: false,
			session: SESSION_B,
		};
		const first = reuseUnchangedSessionViews(cache, [baseA, baseB]);
		const second = reuseUnchangedSessionViews(cache, [{ ...baseA, hasDraft: true }, { ...baseB }]);

		expect(second[0]).not.toBe(first[0]);
		expect(second[0]?.hasDraft).toBe(true);
		expect(second[1]).toBe(first[1]);
	});
});
