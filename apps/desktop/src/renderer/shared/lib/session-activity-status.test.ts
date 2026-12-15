import { describe, expect, it } from "vitest";
import { resolveSessionStatus, type SessionActivity } from "./session-activity-status";

function activity(partial: Partial<SessionActivity> = {}): SessionActivity {
	return {
		runningPaths: new Set(),
		waitingPaths: new Map(),
		attentionPaths: new Set(),
		...partial,
	};
}

describe("resolveSessionStatus", () => {
	it("reports nothing for an idle session that has already been seen", () => {
		expect(resolveSessionStatus("/a", activity())).toBeUndefined();
	});

	it("reports unread only after the session stopped running and is no longer waiting", () => {
		const attentionPaths = new Set(["/a"]);
		expect(resolveSessionStatus("/a", activity({ attentionPaths, runningPaths: new Set(["/a"]) }))).toBe("running");
		expect(resolveSessionStatus("/a", activity({ attentionPaths, waitingPaths: new Map([["/a", 1]]) }))).toBe(
			"waiting",
		);
		expect(resolveSessionStatus("/a", activity({ attentionPaths }))).toBe("unread");
	});

	it("prefers waiting over running and ignores drained waiting counters", () => {
		const runningPaths = new Set(["/a"]);
		expect(resolveSessionStatus("/a", activity({ runningPaths, waitingPaths: new Map([["/a", 2]]) }))).toBe(
			"waiting",
		);
		expect(resolveSessionStatus("/a", activity({ runningPaths, waitingPaths: new Map([["/a", 0]]) }))).toBe(
			"running",
		);
	});
});
