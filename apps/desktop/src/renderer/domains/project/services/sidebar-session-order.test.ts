import type { SessionInfo } from "@shared/store/atoms";
import { describe, expect, it } from "vitest";
import {
	buildSidebarSessionOrdering,
	moveKeyBefore,
	orderSidebarSessions,
	SIDEBAR_SESSION_EXPAND_STEP,
	SIDEBAR_SESSION_MAX_VISIBLE,
} from "./sidebar-session-order";

function session(path: string, modifiedAt: number, createdAt?: number): SessionInfo {
	return { id: path, path, cwd: "C:/workspace", firstMessage: path, modifiedAt, createdAt };
}

describe("sidebar session ordering", () => {
	it("places recently pinned sessions first and keeps unpinned sessions newest-first", () => {
		const sessions = [session("old", 1), session("new", 3), session("middle", 2)];
		const pins = new Map([
			["old", 20],
			["middle", 10],
		]);
		expect(orderSidebarSessions(sessions, pins).map(({ path }) => path)).toEqual(["old", "middle", "new"]);
	});

	it("never hides pinned sessions behind the collapsed limit", () => {
		const sessions = Array.from({ length: 8 }, (_, index) => session(String(index), 100 - index));
		const pins = new Map(sessions.slice(0, 6).map(({ path }, index) => [path, index + 1]));
		const ordering = buildSidebarSessionOrdering(sessions, pins, { defaultVisibleCount: 5, extraVisibleCount: 0 });

		expect(ordering.visible).toHaveLength(6);
		expect(ordering.visible.every(({ path }) => pins.has(path))).toBe(true);
		expect(ordering.hiddenCount).toBe(2);
		expect(ordering.hasMore).toBe(true);
	});

	it("returns every session when expanded without a cap", () => {
		const sessions = [session("one", 1), session("two", 2)];
		const ordering = buildSidebarSessionOrdering(sessions, new Map(), {
			defaultVisibleCount: 1,
			extraVisibleCount: Number.POSITIVE_INFINITY,
		});
		expect(ordering.visible.map(({ path }) => path)).toEqual(["two", "one"]);
		expect(ordering.hiddenCount).toBe(0);
		expect(ordering.canCollapse).toBe(true);
	});

	it("expands in steps up to the sidebar cap, then reports the rest as hidden for the full list", () => {
		const sessions = Array.from({ length: 50 }, (_, index) => session(`s${index}`, 1000 - index));
		const at = (extraVisibleCount: number) =>
			buildSidebarSessionOrdering(sessions, new Map(), {
				defaultVisibleCount: 5,
				extraVisibleCount,
				maxVisibleCount: SIDEBAR_SESSION_MAX_VISIBLE,
			});

		const collapsed = at(0);
		expect(collapsed.visible).toHaveLength(5);
		expect(collapsed).toMatchObject({ hiddenCount: 45, canExpandMore: true, canCollapse: false });

		const once = at(SIDEBAR_SESSION_EXPAND_STEP);
		expect(once.visible).toHaveLength(15);
		expect(once).toMatchObject({ hiddenCount: 35, canExpandMore: true, canCollapse: true });

		const capped = at(SIDEBAR_SESSION_EXPAND_STEP * 3);
		expect(capped.visible).toHaveLength(SIDEBAR_SESSION_MAX_VISIBLE);
		expect(capped.visible.at(-1)?.path).toBe("s29");
		expect(capped).toMatchObject({ hiddenCount: 20, canExpandMore: false, canCollapse: true });
		// 到上限后再加也不会继续铺开。
		expect(at(SIDEBAR_SESSION_EXPAND_STEP * 10).visible).toHaveLength(SIDEBAR_SESSION_MAX_VISIBLE);
	});

	it("stops offering more once every session is shown below the cap", () => {
		const sessions = Array.from({ length: 12 }, (_, index) => session(`s${index}`, 100 - index));
		const ordering = buildSidebarSessionOrdering(sessions, new Map(), {
			defaultVisibleCount: 5,
			extraVisibleCount: SIDEBAR_SESSION_EXPAND_STEP,
			maxVisibleCount: SIDEBAR_SESSION_MAX_VISIBLE,
		});
		expect(ordering.visible).toHaveLength(12);
		expect(ordering).toMatchObject({ hiddenCount: 0, canExpandMore: false, canCollapse: true });
	});

	it("keeps all pinned sessions visible even when they exceed the cap", () => {
		const sessions = Array.from({ length: 40 }, (_, index) => session(`s${index}`, 100 - index));
		const pins = new Map(sessions.slice(0, 35).map(({ path }, index) => [path, 100 - index]));
		const ordering = buildSidebarSessionOrdering(sessions, pins, {
			defaultVisibleCount: 5,
			extraVisibleCount: 0,
			maxVisibleCount: SIDEBAR_SESSION_MAX_VISIBLE,
		});
		expect(ordering.visible).toHaveLength(35);
		expect(ordering).toMatchObject({ hiddenCount: 5, canExpandMore: false, canCollapse: false });
	});

	it("appends the open session after the window instead of expanding the whole list", () => {
		const sessions = Array.from({ length: 20 }, (_, index) => session(`s${index}`, 100 - index));
		const ordering = buildSidebarSessionOrdering(sessions, new Map(), {
			defaultVisibleCount: 5,
			extraVisibleCount: 0,
			maxVisibleCount: SIDEBAR_SESSION_MAX_VISIBLE,
			isRevealed: (item) => item.path === "s12",
		});
		expect(ordering.visible.map(({ path }) => path)).toEqual(["s0", "s1", "s2", "s3", "s4", "s12"]);
		expect(ordering.revealed?.path).toBe("s12");
		expect(ordering).toMatchObject({ hiddenCount: 14, canExpandMore: true, canCollapse: false });

		// 展开到覆盖它时归位，不再重复出现。
		const expanded = buildSidebarSessionOrdering(sessions, new Map(), {
			defaultVisibleCount: 5,
			extraVisibleCount: SIDEBAR_SESSION_EXPAND_STEP,
			isRevealed: (item) => item.path === "s12",
		});
		expect(expanded.revealed).toBeUndefined();
		expect(expanded.visible.map(({ path }) => path)).toEqual(sessions.slice(0, 15).map(({ path }) => path));
	});

	it("does not offer an empty expansion when the open session was the only hidden one", () => {
		const sessions = Array.from({ length: 6 }, (_, index) => session(`s${index}`, 100 - index));
		const ordering = buildSidebarSessionOrdering(sessions, new Map(), {
			defaultVisibleCount: 5,
			extraVisibleCount: 0,
			maxVisibleCount: SIDEBAR_SESSION_MAX_VISIBLE,
			isRevealed: (item) => item.path === "s5",
		});
		expect(ordering.visible).toHaveLength(6);
		expect(ordering).toMatchObject({ hiddenCount: 0, canExpandMore: false, canCollapse: false });
	});

	it("puts running or waiting sessions ahead of idle ones when sorting by latest reply", () => {
		const sessions = [session("recent", 30), session("running", 10), session("waiting", 20), session("pinned", 1)];
		const ordered = orderSidebarSessions(sessions, new Map([["pinned", 1]]), {
			sort: "updated",
			activePaths: new Set(["running", "waiting"]),
		});

		expect(ordered.map(({ path }) => path)).toEqual(["pinned", "waiting", "running", "recent"]);
	});

	it("orders by creation time without lifting active sessions, falling back to activity time", () => {
		const sessions = [
			session("created-first", 300, 10),
			session("created-last", 100, 50),
			session("no-header", 40),
			session("running", 500, 20),
		];
		const ordered = orderSidebarSessions(sessions, new Map(), {
			sort: "created",
			activePaths: new Set(["running"]),
		});

		expect(ordered.map(({ path }) => path)).toEqual(["created-last", "no-header", "running", "created-first"]);
	});

	it("follows manual order without lifting active sessions, placing newly created sessions at the top of unpinned", () => {
		const sessions = [
			session("pinned", 1),
			session("first", 10),
			session("second", 20),
			session("brand-new", 5),
			session("running", 30),
		];
		const ordered = orderSidebarSessions(sessions, new Map([["pinned", 100]]), {
			sort: "manual",
			activePaths: new Set(["running"]),
			manualOrder: ["second", "running", "first"],
		});

		expect(ordered.map(({ path }) => path)).toEqual(["pinned", "brand-new", "second", "running", "first"]);
	});

	it("supports custom keyOf so automation groups stay pinned to their manual slot across new runs", () => {
		const sessions = [session("run-latest", 50), session("chat-a", 40), session("chat-b", 30)];
		const ordered = orderSidebarSessions(sessions, new Map(), {
			sort: "manual",
			activePaths: new Set(),
			manualOrder: ["conversation:chat-b", "automation-group:task-1", "conversation:chat-a"],
			keyOf: (item) => (item.path === "run-latest" ? "automation-group:task-1" : `conversation:${item.path}`),
		});

		expect(ordered.map(({ path }) => path)).toEqual(["chat-b", "run-latest", "chat-a"]);
	});

	it("moves keys cleanly and returns null on no-op moves", () => {
		expect(moveKeyBefore(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
		expect(moveKeyBefore(["a", "b", "c"], "a", null)).toEqual(["b", "c", "a"]);
		expect(moveKeyBefore(["a", "b", "c"], "a", "b")).toBeNull();
		expect(moveKeyBefore(["a", "b", "c"], "b", "b")).toBeNull();
		expect(moveKeyBefore(["a", "b", "c"], "missing", "a")).toBeNull();
	});
});
