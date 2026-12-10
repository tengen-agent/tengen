import { describe, expect, it, vi } from "vitest";
import {
	mergeSessionPins,
	parseSessionPins,
	removeSessionPins,
	reorderSessionPins,
	serializeSessionPins,
	sessionPinsFromSnapshot,
	setSessionPinned,
} from "./session-pins.js";

describe("session pins", () => {
	it("parses only the current schema and valid records", () => {
		expect(
			Array.from(
				parseSessionPins({
					schemaVersion: 1,
					pins: [
						{ path: "C:/sessions/one.jsonl", pinnedAt: 10 },
						{ path: "", pinnedAt: 20 },
						{ path: "C:/sessions/bad.jsonl", pinnedAt: Number.NaN },
					],
				}),
			),
		).toEqual([["C:/sessions/one.jsonl", 10]]);
		expect(parseSessionPins({ schemaVersion: 2, pins: [] }).size).toBe(0);
		expect(parseSessionPins("invalid").size).toBe(0);
		expect(sessionPinsFromSnapshot(undefined).size).toBe(0);
	});

	it("round-trips through the file format", () => {
		const pins = new Map([
			["one", 1],
			["two", 2],
		]);
		expect(parseSessionPins(JSON.parse(JSON.stringify(serializeSessionPins(pins))))).toEqual(pins);
	});

	it("keeps recent pin ordering monotonic when the clock does not advance", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(100);
		try {
			const first = setSessionPinned(new Map(), { path: "one", pinned: true });
			const second = setSessionPinned(first, { path: "two", pinned: true });
			expect(second.get("two")).toBeGreaterThan(second.get("one")!);
		} finally {
			clock.mockRestore();
		}
	});

	it("pins, refreshes pin order, and unpins without mutating the input", () => {
		const initial = new Map([["one", 1]]);
		const pinned = setSessionPinned(initial, { path: "two", pinned: true, pinnedAt: 2 });
		const refreshed = setSessionPinned(pinned, { path: "one", pinned: true, pinnedAt: 3 });
		const unpinned = setSessionPinned(refreshed, { path: "two", pinned: false });

		expect(Array.from(initial)).toEqual([["one", 1]]);
		expect(Array.from(refreshed)).toEqual([
			["one", 3],
			["two", 2],
		]);
		expect(Array.from(unpinned)).toEqual([["one", 3]]);
	});

	it("removes only known paths and keeps the same map when nothing changes", () => {
		const pins = new Map([
			["one", 1],
			["two", 2],
		]);
		expect(removeSessionPins(pins, ["missing"])).toBe(pins);
		expect(Array.from(removeSessionPins(pins, ["one", "missing"]))).toEqual([["two", 2]]);
		expect(pins.size).toBe(2);
	});

	it("merges legacy pins keeping the newer time for the same path", () => {
		const current = new Map([
			["one", 5],
			["two", 1],
		]);
		const merged = mergeSessionPins(
			current,
			new Map([
				["one", 3],
				["two", 4],
				["three", 2],
			]),
		);
		expect(Array.from(merged).sort()).toEqual([
			["one", 5],
			["three", 2],
			["two", 4],
		]);
		expect(mergeSessionPins(current, new Map([["one", 1]]))).toBe(current);
	});

	it("reorders a pinned subset by reassigning existing timestamps without disturbing other pins", () => {
		const current = new Map([
			["p1", 300],
			["other-project", 250],
			["p2", 200],
			["p3", 100],
		]);

		const reordered = reorderSessionPins(current, ["p3", "p1", "p2"]);
		expect(reordered.get("p3")).toBe(300);
		expect(reordered.get("p1")).toBe(200);
		expect(reordered.get("p2")).toBe(100);
		expect(reordered.get("other-project")).toBe(250);

		// 再次按相同顺序重排返回原引用，避免无意义写盘。
		expect(reorderSessionPins(reordered, ["p3", "p1", "p2"])).toBe(reordered);
		expect(reorderSessionPins(reordered, ["p3"])).toBe(reordered);
	});

	it("breaks duplicate timestamps when reordering while keeping all values positive", () => {
		const tied = new Map([
			["a", 1],
			["b", 1],
		]);

		const reordered = reorderSessionPins(tied, ["b", "a"]);
		expect(reordered.get("b")!).toBeGreaterThan(reordered.get("a")!);
		expect(reordered.get("a")!).toBeGreaterThan(0);
	});
});
