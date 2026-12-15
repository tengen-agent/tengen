// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultSessionRowView, type DefaultSessionRowViewProps } from "./DefaultSessionRowView";
import { ProjectRowView, type ProjectRowViewProps } from "./ProjectRowView";
import { SessionDraftIndicator } from "./index";
import { SessionRowView, type SessionRowViewProps } from "./SessionRowView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
	if (root) {
		act(() => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
});

function mount(element: ReactElement): HTMLDivElement {
	if (root) {
		act(() => root?.unmount());
	}
	container?.remove();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root?.render(element);
	});
	return container;
}

function projectRowProps(overrides: Partial<SessionRowViewProps> = {}): SessionRowViewProps {
	return {
		active: false,
		label: "Tengen Release via Gh",
		renaming: false,
		running: false,
		scheduled: false,
		onOpenContextMenu: vi.fn(),
		onRename: vi.fn(),
		onRenameDone: vi.fn(),
		onSelect: vi.fn(),
		...overrides,
	};
}

function defaultRowProps(overrides: Partial<DefaultSessionRowViewProps> = {}): DefaultSessionRowViewProps {
	return {
		active: false,
		contextMenuEnabled: true,
		label: "Daily Planning",
		renaming: false,
		running: false,
		scheduled: false,
		onOpenContextMenu: vi.fn(),
		onRename: vi.fn(),
		onRenameDone: vi.fn(),
		onSelect: vi.fn(),
		...overrides,
	};
}

describe("SessionDraftIndicator", () => {
	it("exposes the supplied label and stays decorative without one", () => {
		const labeled = mount(<SessionDraftIndicator label="Draft" />);
		expect(labeled.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Draft");

		const decorative = mount(<SessionDraftIndicator />);
		expect(decorative.querySelector('[aria-hidden="true"]')).not.toBeNull();
		expect(decorative.querySelector('[role="img"]')).toBeNull();
	});
});

describe("SessionRowView draft indicator", () => {
	it("shows a trailing draft icon and tooltip when an inactive project session has a draft", () => {
		const el = mount(<SessionRowView {...projectRowProps({ hasDraft: true, draftLabel: "草稿" })} />);

		const indicator = el.querySelector<HTMLElement>('[role="img"][aria-label="草稿"]');
		expect(indicator).not.toBeNull();
		expect(indicator?.getAttribute("title")).toBe("草稿");
		expect(indicator?.className).toContain("icon-[solar--pen-2-linear]");
		expect(el.querySelector('[data-session-title="true"]')?.getAttribute("title")).toBe("Tengen Release via Gh\n草稿");
	});

	it("hides the draft indicator while the session is active or being renamed", () => {
		const activeEl = mount(
			<SessionRowView {...projectRowProps({ active: true, hasDraft: true, draftLabel: "草稿" })} />,
		);
		expect(activeEl.querySelector('[data-session-draft="true"]')).toBeNull();
		expect(activeEl.querySelector('[data-session-title="true"]')?.getAttribute("title")).toBe("Tengen Release via Gh");

		const renamingEl = mount(
			<SessionRowView {...projectRowProps({ renaming: true, hasDraft: true, draftLabel: "草稿" })} />,
		);
		expect(renamingEl.querySelector('[data-session-draft="true"]')).toBeNull();
	});
});

describe("DefaultSessionRowView draft indicator", () => {
	it("shows the draft icon alongside secondary project labels and team avatars when inactive", () => {
		const el = mount(
			<DefaultSessionRowView
				{...defaultRowProps({
					hasDraft: true,
					draftLabel: "Draft",
					secondaryLabel: "tengen",
					trailingAvatarUrls: ["/avatar.webp"],
				})}
			/>,
		);

		const indicator = el.querySelector<HTMLElement>('[role="img"][aria-label="Draft"]');
		expect(indicator).not.toBeNull();
		expect(indicator?.getAttribute("title")).toBe("Draft");
		expect(el.textContent).toContain("tengen");
		expect(el.querySelector('[data-avatar-stack="true"]')).not.toBeNull();
		expect(el.querySelector('[data-session-title="true"]')?.getAttribute("title")).toBe("Daily Planning\nDraft");
	});

	it("hides the draft icon when the default session row is active", () => {
		const el = mount(
			<DefaultSessionRowView {...defaultRowProps({ active: true, hasDraft: true, draftLabel: "Draft" })} />,
		);

		expect(el.querySelector('[data-session-draft="true"]')).toBeNull();
	});
});

function leadingIcons(el: HTMLElement): HTMLElement[] {
	return [...el.querySelectorAll<HTMLElement>('[data-session-leading-icon="true"]')];
}

describe("SessionRowView unread indicator", () => {
	it("replaces the scheduled and fork icons with a labelled unread dot and names it in the tooltip", () => {
		const el = mount(
			<SessionRowView {...projectRowProps({ unread: true, unreadLabel: "New result", scheduled: true, forked: true })} />,
		);

		const icons = leadingIcons(el);
		expect(icons).toHaveLength(1);
		expect(icons[0]?.getAttribute("data-session-unread")).toBe("true");
		expect(el.querySelector('[role="img"][aria-label="New result"]')).toBe(icons[0]);
		expect(el.querySelector('[data-session-title="true"]')?.getAttribute("title")).toBe(
			"Tengen Release via Gh\nNew result",
		);
	});

	it("yields to the running spinner and the waiting question mark", () => {
		const running = mount(<SessionRowView {...projectRowProps({ unread: true, unreadLabel: "New result", running: true })} />);
		expect(running.querySelector('[data-session-unread="true"]')).toBeNull();
		expect(leadingIcons(running)[0]?.className).toContain("icon-[solar--refresh-linear]");
		expect(running.querySelector('[data-session-title="true"]')?.getAttribute("title")).toBe("Tengen Release via Gh");

		const waiting = mount(<SessionRowView {...projectRowProps({ unread: true, unreadLabel: "New result", waiting: true })} />);
		expect(waiting.querySelector('[data-session-unread="true"]')).toBeNull();
		expect(leadingIcons(waiting)[0]?.getAttribute("data-session-waiting")).toBe("true");
	});
});

describe("DefaultSessionRowView unread indicator", () => {
	it("shows the unread dot instead of tag dots and the pinned icon", () => {
		const el = mount(
			<DefaultSessionRowView
				{...defaultRowProps({ unread: true, unreadLabel: "New result", pinned: true, tagColors: ["amber"] })}
			/>,
		);

		const icons = leadingIcons(el);
		expect(icons).toHaveLength(1);
		expect(icons[0]?.getAttribute("data-session-unread")).toBe("true");
		expect(icons[0]?.getAttribute("aria-label")).toBe("New result");
		expect(el.querySelector('[data-session-title="true"]')?.getAttribute("title")).toBe("Daily Planning\nNew result");
	});

	it("keeps the spinner while the session is still running", () => {
		const el = mount(<DefaultSessionRowView {...defaultRowProps({ unread: true, running: true })} />);

		expect(el.querySelector('[data-session-unread="true"]')).toBeNull();
		expect(leadingIcons(el)[0]?.className).toContain("icon-[solar--refresh-linear]");
	});
});

function projectHeaderProps(overrides: Partial<ProjectRowViewProps> = {}): ProjectRowViewProps {
	return {
		displayName: "tengen",
		expanded: false,
		hasRunning: false,
		isActive: false,
		newSessionTitle: "New session",
		onCollapse: vi.fn(),
		onExpand: vi.fn(),
		onNavigateProject: vi.fn(),
		onNewSession: vi.fn(),
		onOpenContextMenu: vi.fn(),
		projectCwd: "/work/tengen",
		projectType: "normal",
		...overrides,
	};
}

describe("ProjectRowView unread dot", () => {
	it("marks a project whose sessions finished unseen, below the running and waiting signals", () => {
		const unread = mount(<ProjectRowView {...projectHeaderProps({ hasUnread: true })} />);
		expect(unread.querySelector('[data-unread-dot="true"]')).not.toBeNull();

		const running = mount(<ProjectRowView {...projectHeaderProps({ hasUnread: true, hasRunning: true })} />);
		expect(running.querySelector('[data-unread-dot="true"]')).toBeNull();
		expect(running.querySelector(".project-running-ping")).not.toBeNull();

		const idle = mount(<ProjectRowView {...projectHeaderProps()} />);
		expect(idle.querySelector('[data-unread-dot="true"]')).toBeNull();
	});
});
