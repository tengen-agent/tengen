// @vitest-environment jsdom
import { act, type JSX, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectGroupView, type ProjectGroupViewProps } from "./ProjectGroupView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
	if (root) act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
});

function mount(element: ReactElement): HTMLDivElement {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => root?.render(element));
	return container;
}

type Item = { key: string };
const noop = (): void => {};

function groupProps(sessions: Partial<ProjectGroupViewProps<Item>["sessions"]> = {}): ProjectGroupViewProps<Item> {
	return {
		projectRow: {
			displayName: "Tengen",
			expanded: true,
			hasRunning: false,
			isActive: false,
			newSessionTitle: "New",
			onCollapse: noop,
			onExpand: noop,
			onNavigateProject: noop,
			onNewSession: noop,
			onOpenContextMenu: noop,
			projectCwd: "/work/tengen",
			projectType: "normal",
		},
		emptySessions: <span>empty</span>,
		sessions: {
			expanded: true,
			renderSession: (item) => (
				<div key={item.key} data-testid="session-row">
					{item.key}
				</div>
			),
			scrollParent: null,
			sessions: [{ key: "a" }, { key: "b" }],
			...sessions,
		},
	};
}

/** 宿主侧的最小状态：收起态 2 条，展开后 4 条且已到上限，底部改为查看全部。 */
function Harness(): JSX.Element {
	const [expanded, setExpanded] = useState(false);
	const [viewedAll, setViewedAll] = useState(false);
	const keys = expanded ? ["a", "b", "c", "d"] : ["a", "b"];
	return (
		<>
			<ProjectGroupView
				{...groupProps({
					sessions: keys.map((key) => ({ key })),
					more: expanded
						? { kind: "viewAll", label: "View all (9)", onSelect: () => setViewedAll(true) }
						: { kind: "expand", label: "More (7)", onSelect: () => setExpanded(true) },
					collapse: expanded ? { label: "Collapse", onSelect: () => setExpanded(false) } : undefined,
				})}
			/>
			{viewedAll && <p>full list opened</p>}
		</>
	);
}

const rowCount = (scope: HTMLElement): number => scope.querySelectorAll('[data-testid="session-row"]').length;
const projectRow = (scope: HTMLElement): HTMLElement | null => scope.querySelector('[title="/work/tengen"]');
const isProjectRowSticky = (scope: HTMLElement): boolean =>
	projectRow(scope)?.parentElement?.className.includes("sticky") ?? false;
const footerButton = (scope: HTMLElement, label: string): HTMLButtonElement | undefined =>
	[...scope.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);
const headerCollapse = (scope: HTMLElement): HTMLButtonElement | null =>
	projectRow(scope)?.querySelector('button[aria-label="Collapse"]') ?? null;

describe("ProjectGroupView 会话展开操作", () => {
	it("展开后项目行吸顶并可从项目行或底部收起，到上限时底部改为查看全部", () => {
		const view = mount(<Harness />);
		expect(rowCount(view)).toBe(2);
		expect(isProjectRowSticky(view)).toBe(false);
		expect(headerCollapse(view)).toBeNull();
		expect(footerButton(view, "Collapse")).toBeUndefined();

		act(() => footerButton(view, "More (7)")?.click());
		expect(rowCount(view)).toBe(4);
		expect(isProjectRowSticky(view)).toBe(true);
		expect(footerButton(view, "More (7)")).toBeUndefined();

		act(() => footerButton(view, "View all (9)")?.click());
		expect(view.textContent).toContain("full list opened");

		act(() => headerCollapse(view)?.click());
		expect(rowCount(view)).toBe(2);
		expect(isProjectRowSticky(view)).toBe(false);

		act(() => footerButton(view, "More (7)")?.click());
		act(() => footerButton(view, "Collapse")?.click());
		expect(rowCount(view)).toBe(2);
		expect(headerCollapse(view)).toBeNull();
	});

	it("全部显示后底部只剩收起", () => {
		const view = mount(<ProjectGroupView {...groupProps({ collapse: { label: "Collapse", onSelect: noop } })} />);
		const footerButtons = [...view.querySelectorAll("button")].filter((button) => !projectRow(view)?.contains(button));
		expect(footerButtons.map((button) => button.textContent?.trim())).toEqual(["Collapse"]);
	});
});
