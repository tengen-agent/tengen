import type { IpcRenderer } from "electron";
import { describe, expect, it } from "vitest";
import { createProjectApi } from "./project.js";
import { createSessionPinsApi } from "./session-pins.js";

describe("sidebar reorder preload IPC contracts", () => {
	it("forwards project reorder through tengen:projects:reorder", async () => {
		const calls: unknown[][] = [];
		const ipc = {
			invoke: async (...args: unknown[]) => {
				calls.push(args);
				return undefined;
			},
		} as unknown as IpcRenderer;
		const { project } = createProjectApi(ipc);

		await project.reorder(["/work/b", "/work/a"]);

		expect(calls).toEqual([["tengen:projects:reorder", ["/work/b", "/work/a"]]]);
	});

	it("forwards pinned session reorder through tengen:session-pins:reorder", async () => {
		const calls: unknown[][] = [];
		const ipc = {
			invoke: async (...args: unknown[]) => {
				calls.push(args);
				return { pins: [{ path: "/s2.jsonl", pinnedAt: 20 }] };
			},
		} as unknown as IpcRenderer;
		const { sessionPins } = createSessionPinsApi(ipc);

		const snapshot = await sessionPins.reorder(["/s2.jsonl", "/s1.jsonl"]);

		expect(calls).toEqual([["tengen:session-pins:reorder", ["/s2.jsonl", "/s1.jsonl"]]]);
		expect(snapshot).toEqual({ pins: [{ path: "/s2.jsonl", pinnedAt: 20 }] });
	});
});
