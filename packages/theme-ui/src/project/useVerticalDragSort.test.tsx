// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultSessionListView } from "./DefaultSessionListView";
import { DefaultSessionRowView } from "./DefaultSessionRowView";
import { ProjectGroupView } from "./ProjectGroupView";
import { SessionRowView } from "./SessionRowView";
import { useVerticalDragSort, type VerticalDragItemProps } from "./useVerticalDragSort";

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

function dispatchDrag(
	element: Element,
	type: "dragstart" | "dragover" | "drop" | "dragend" | "dragleave",
	dataTransfer: ReturnType<typeof createDataTransfer>,
	clientY = 0,
): Event {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
	Object.defineProperty(event, "clientY", { value: clientY });
	act(() => {
		element.dispatchEvent(event);
	});
	return event;
}

function mockRect(element: Element, top: number, height = 30): void {
	vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
		top,
		bottom: top + height,
		left: 0,
		right: 200,
		width: 200,
		height,
		x: 0,
		y: top,
		toJSON: () => ({}),
	});
}

describe("useVerticalDragSort and project/session views", () => {
	it("reorders project groups using top/bottom half hit-testing and exposes drop indicators", () => {
		const moves: Array<[string, string | null]> = [];
		function Harness() {
			const keys = ["p1", "p2", "p3"];
			const drag = useVerticalDragSort({
				mime: "application/x-test-project",
				scopeId: "projects",
				keys,
				onMove: (from, before) => moves.push([from, before]),
			});
			return (
				<div data-testid="list" {...drag.containerProps}>
					{keys.map((key) => {
						const itemDrag: VerticalDragItemProps = {
							draggable: true,
							dragging: drag.draggingKey === key,
							dropPosition: drag.getDropPosition(key),
							onDragStart: (e) => drag.handlers.onDragStart(e, key),
							onDragEnd: drag.handlers.onDragEnd,
							onDragOver: (e) => drag.handlers.onDragOver(e, key),
							onDrop: (e) => drag.handlers.onDrop(e, key),
						};
						return (
							<ProjectGroupView
								key={key}
								drag={itemDrag}
								projectRow={{
									displayName: key,
									expanded: false,
									hasRunning: false,
									isActive: false,
									newSessionTitle: "New",
									onCollapse: () => {},
									onExpand: () => {},
									onNavigateProject: () => {},
									onNewSession: () => {},
									onOpenContextMenu: () => {},
									projectCwd: `/work/${key}`,
									projectType: "normal",
								}}
								emptySessions={<span />}
								sessions={{
									expanded: false,
									hasMore: false,
									labels: { collapse: "Less", expand: "More" },
									onToggleShowAll: () => {},
									renderSession: () => null,
									scrollParent: null,
									sessions: [],
									showAll: false,
								}}
							/>
						);
					})}
				</div>
			);
		}

		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		act(() => root!.render(<Harness />));

		const groups = [...container.querySelectorAll(".project-group-contain")];
		const rows = [...container.querySelectorAll('[draggable="true"]')];
		expect(groups).toHaveLength(3);
		expect(rows).toHaveLength(3);
		groups.forEach((group, index) => mockRect(group, index * 30, 30));

		// 拖 p3 到 p1 上半部 -> 插到 p1 前面
		const dt = createDataTransfer();
		dispatchDrag(rows[2]!, "dragstart", dt, 70);
		expect(groups[2]!.className).toContain("opacity-40");
		dispatchDrag(groups[0]!, "dragover", dt, 5);
		expect(groups[0]!.querySelector('[data-drop-indicator="before"]')).not.toBeNull();
		dispatchDrag(groups[0]!, "drop", dt, 5);
		expect(moves).toEqual([["p3", "p1"]]);
		expect(groups[0]!.querySelector('[data-drop-indicator="before"]')).toBeNull();

		// 拖 p1 到 p3 下半部 -> 插到末尾（null）
		const dt2 = createDataTransfer();
		dispatchDrag(rows[0]!, "dragstart", dt2, 10);
		dispatchDrag(groups[2]!, "dragover", dt2, 85);
		expect(groups[2]!.querySelector('[data-drop-indicator="after"]')).not.toBeNull();
		dispatchDrag(groups[2]!, "drop", dt2, 85);
		expect(moves).toEqual([
			["p3", "p1"],
			["p1", null],
		]);
	});

	it("enforces same-zone canDrop, isolates scopes, and disables dragging on renaming/nested rows", () => {
		const movesA: Array<[string, string | null]> = [];
		const movesB: Array<[string, string | null]> = [];

		function Harness() {
			const itemsA = [
				{ key: "pin-1", label: "Pin 1", pinned: true, renaming: false, nested: false },
				{ key: "pin-2", label: "Pin 2", pinned: true, renaming: false, nested: false },
				{ key: "unpin-1", label: "Unpin 1", pinned: false, renaming: true, nested: false },
				{ key: "nested-1", label: "Nested 1", pinned: false, renaming: false, nested: true },
			];
			const dragA = useVerticalDragSort({
				mime: "application/x-test-session",
				scopeId: "scope-a",
				keys: itemsA.filter((item) => !item.nested).map((item) => item.key),
				canDrag: (key) => {
					const found = itemsA.find((item) => item.key === key);
					return Boolean(found && !found.renaming && !found.nested);
				},
				canDrop: (from, target) => {
					const a = itemsA.find((item) => item.key === from);
					const b = itemsA.find((item) => item.key === target);
					return Boolean(a && b && a.pinned === b.pinned);
				},
				onMove: (from, before) => movesA.push([from, before]),
			});
			const dragB = useVerticalDragSort({
				mime: "application/x-test-session",
				scopeId: "scope-b",
				keys: ["other-1"],
				onMove: (from, before) => movesB.push([from, before]),
			});
			return (
				<div>
					<DefaultSessionListView
						hasMore={false}
						labels={{
							collapse: "Less",
							expand: "More",
							more: "More",
							emptyTitle: "",
							emptyDescription: "",
						}}
						listDragProps={dragA.containerProps}
						onToggleShowAll={() => {}}
						scrollParent={null}
						sessions={itemsA}
						showAll={false}
						totalCount={itemsA.length}
						visibleSessions={itemsA}
						renderSession={(item) => (
							<DefaultSessionRowView
								key={item.key}
								active={false}
								contextMenuEnabled={true}
								drag={{
									draggable: true,
									dragging: dragA.draggingKey === item.key,
									dropPosition: dragA.getDropPosition(item.key),
									onDragStart: (e) => dragA.handlers.onDragStart(e, item.key),
									onDragEnd: dragA.handlers.onDragEnd,
									onDragOver: (e) => dragA.handlers.onDragOver(e, item.key),
									onDrop: (e) => dragA.handlers.onDrop(e, item.key),
								}}
								label={item.label}
								nested={item.nested}
								onOpenContextMenu={() => {}}
								onRename={() => {}}
								onRenameDone={() => {}}
								onSelect={() => {}}
								pinned={item.pinned}
								renaming={item.renaming}
								running={false}
								scheduled={false}
							/>
						)}
					/>
					<SessionRowView
						active={false}
						drag={{
							draggable: true,
							dragging: dragB.draggingKey === "other-1",
							dropPosition: dragB.getDropPosition("other-1"),
							onDragStart: (e) => dragB.handlers.onDragStart(e, "other-1"),
							onDragEnd: dragB.handlers.onDragEnd,
							onDragOver: (e) => dragB.handlers.onDragOver(e, "other-1"),
							onDrop: (e) => dragB.handlers.onDrop(e, "other-1"),
						}}
						label="Other scope"
						onOpenContextMenu={() => {}}
						onRename={() => {}}
						onRenameDone={() => {}}
						onSelect={() => {}}
						renaming={false}
						running={false}
						scheduled={false}
					/>
				</div>
			);
		}

		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		act(() => root!.render(<Harness />));

		const rows = [...container.querySelectorAll(".group\\/session-row")];
		expect(rows).toHaveLength(5);
		// 重命名行与自动化嵌套子行均不可拖动。
		expect(rows[0]!.getAttribute("draggable")).toBe("true");
		expect(rows[1]!.getAttribute("draggable")).toBe("true");
		expect(rows[2]!.getAttribute("draggable")).toBeNull();
		expect(rows[3]!.getAttribute("draggable")).toBeNull();

		rows.forEach((row, index) => mockRect(row, index * 30, 30));

		// 拖置顶项 pin-1 到未置顶项 unpin-1：跨区被拒绝。
		const dt = createDataTransfer();
		dispatchDrag(rows[0]!, "dragstart", dt, 10);
		const crossZoneEvent = dispatchDrag(rows[2]!, "dragover", dt, 65);
		expect(crossZoneEvent.defaultPrevented).toBe(false);
		expect(rows[2]!.querySelector("[data-drop-indicator]")).toBeNull();

		// 跨作用域拖到 scope-b：同样被拒绝。
		const crossScopeEvent = dispatchDrag(rows[4]!, "dragover", dt, 125);
		expect(crossScopeEvent.defaultPrevented).toBe(false);
		expect(rows[4]!.querySelector("[data-drop-indicator]")).toBeNull();

		// 拖到同区 pin-2 下半部：允许落位。
		const sameZoneEvent = dispatchDrag(rows[1]!, "dragover", dt, 55);
		expect(sameZoneEvent.defaultPrevented).toBe(true);
		expect(rows[1]!.querySelector('[data-drop-indicator="after"]')).not.toBeNull();
		dispatchDrag(rows[1]!, "drop", dt, 55);
		expect(movesA).toEqual([["pin-1", "unpin-1"]]);
		expect(movesB).toEqual([]);
	});
});
