// @vitest-environment jsdom
import { createStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPinsSnapshot } from "../../../shared/session-pins";
import {
	applyScopedManualSessionOrder,
	clearLegacySidebarSessionPins,
	parseSidebarSessionManualOrders,
	parseSidebarSessionView,
	pinnedSessionPathsAtom,
	pruneManualSessionOrderAtom,
	removePinnedSessionsAtom,
	reorderManualSessionsAtom,
	reorderPinnedSessionsAtom,
	setSessionPinnedAtom,
	sidebarSessionManualOrderAtom,
	sidebarSessionViewAtom,
	takeLegacySidebarSessionPins,
} from "./project-atoms";

const sessionPins = {
	set: vi.fn(async (_input: { path: string; pinned: boolean }): Promise<SessionPinsSnapshot> => ({ pins: [] })),
	reorder: vi.fn(async (_paths: readonly string[]): Promise<SessionPinsSnapshot> => ({ pins: [] })),
	forget: vi.fn(async (_paths: readonly string[]): Promise<SessionPinsSnapshot> => ({ pins: [] })),
};

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	Object.defineProperty(window, "tengen", { configurable: true, value: { sessionPins } });
});

describe("sidebar session pins", () => {
	it("pins at once and then follows what the main process kept", async () => {
		sessionPins.set.mockResolvedValueOnce({ pins: [{ path: "one", pinnedAt: 42 }] });
		const store = createStore();
		store.set(setSessionPinnedAtom, { path: "one", pinned: true });
		expect(store.get(pinnedSessionPathsAtom).has("one")).toBe(true);
		expect(sessionPins.set).toHaveBeenCalledWith({ path: "one", pinned: true });
		await vi.waitFor(() => expect([...store.get(pinnedSessionPathsAtom)]).toEqual([["one", 42]]));
	});

	it("forgets only pinned paths and skips the round trip when none are", () => {
		const store = createStore();
		store.set(
			pinnedSessionPathsAtom,
			new Map([
				["one", 1],
				["two", 2],
			]),
		);
		store.set(removePinnedSessionsAtom, ["missing"]);
		expect(sessionPins.forget).not.toHaveBeenCalled();
		store.set(removePinnedSessionsAtom, ["one"]);
		expect([...store.get(pinnedSessionPathsAtom)]).toEqual([["two", 2]]);
		expect(sessionPins.forget).toHaveBeenCalledWith(["one"]);
	});

	it("reads and clears the pins an older version kept in localStorage", () => {
		localStorage.setItem(
			"tengen-sidebar-session-pins",
			JSON.stringify({ schemaVersion: 1, pins: [{ path: "old", pinnedAt: 7 }] }),
		);
		expect([...takeLegacySidebarSessionPins()]).toEqual([["old", 7]]);
		clearLegacySidebarSessionPins();
		expect(takeLegacySidebarSessionPins().size).toBe(0);
	});

	it("optimistically reorders pinned sessions and syncs with main process snapshot", async () => {
		sessionPins.reorder.mockResolvedValueOnce({
			pins: [
				{ path: "two", pinnedAt: 20 },
				{ path: "one", pinnedAt: 10 },
			],
		});
		const store = createStore();
		store.set(
			pinnedSessionPathsAtom,
			new Map([
				["one", 20],
				["two", 10],
			]),
		);

		store.set(reorderPinnedSessionsAtom, ["two", "one"]);
		expect(store.get(pinnedSessionPathsAtom).get("two")!).toBeGreaterThan(
			store.get(pinnedSessionPathsAtom).get("one")!,
		);
		expect(sessionPins.reorder.mock.calls).toEqual([[["two", "one"]]]);
		await vi.waitFor(() =>
			expect([...store.get(pinnedSessionPathsAtom)]).toEqual([
				["two", 20],
				["one", 10],
			]),
		);
	});

	it("persists scoped manual session order, refills filtered subsets, and prunes deleted sessions/projects", () => {
		expect(applyScopedManualSessionOrder(["a", "b", "c", "d", "e"], ["b", "d"], ["d", "b"])).toEqual([
			"a",
			"d",
			"c",
			"b",
			"e",
		]);
		expect(parseSidebarSessionView({ schemaVersion: 1, grouping: "project", sort: "manual" })).toEqual({
			grouping: "project",
			sort: "manual",
		});
		expect(
			parseSidebarSessionManualOrders({
				schemaVersion: 1,
				orders: { default: ["a", "a", "", "b"], bad: "nope" },
			}),
		).toEqual({ default: ["a", "b"] });

		const store = createStore();
		store.set(reorderManualSessionsAtom, {
			scopeKey: "project:/work/a",
			baselineKeys: ["conversation:/work/a/1.jsonl", "conversation:/work/a/2.jsonl"],
			orderedSubsetKeys: ["conversation:/work/a/2.jsonl", "conversation:/work/a/1.jsonl"],
		});
		expect(store.get(sidebarSessionViewAtom).sort).toBe("manual");
		expect(store.get(sidebarSessionManualOrderAtom)["project:/work/a"]).toEqual([
			"conversation:/work/a/2.jsonl",
			"conversation:/work/a/1.jsonl",
		]);

		store.set(pruneManualSessionOrderAtom, { sessionPaths: ["/work/a/2.jsonl"] });
		expect(store.get(sidebarSessionManualOrderAtom)["project:/work/a"]).toEqual(["conversation:/work/a/1.jsonl"]);

		store.set(pruneManualSessionOrderAtom, { scopeKeys: ["project:/work/a"] });
		expect(store.get(sidebarSessionManualOrderAtom)["project:/work/a"]).toBeUndefined();
	});
});
