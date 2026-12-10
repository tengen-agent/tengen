import type { ExtensionContext } from "@tengen/coding-agent/extensions";
import { describe, expect, it } from "vitest";
import { BUILTIN_BROWSER_TOOL_NAME, createBuiltinBrowserAgentToolSource } from "./agent-tool.js";
import type { BuiltinBrowserHost } from "./browser-host.js";

function createFakeContext(sessionId: string, cwd: string): ExtensionContext {
	return {
		cwd,
		hasUI: true,
		sessionManager: {
			getSessionId: () => sessionId,
		},
	} as unknown as ExtensionContext;
}

describe("builtin_browser companion Agent tool", () => {
	it("routes navigate, snapshot, screenshot, click, and console through the trusted session identity", async () => {
		const recorded: {
			navigate?: { sessionId: string; workspaceId: string; url?: string };
			click?: { sessionId: string; workspaceId: string; uid: string };
		} = {};
		const host = {
			agentNavigate: async (input: { sessionId: string; workspaceId: string; url?: string }) => {
				recorded.navigate = input;
				return {
					workspaceId: input.workspaceId,
					tabId: "tab-1",
					url: input.url ?? "",
					title: "Local App",
					isLoading: false,
					canGoBack: false,
					canGoForward: false,
					audioMuted: false,
					audible: false,
					discarded: false,
					navigationVersion: 1,
					lastActiveAt: 1,
				};
			},
			agentSnapshot: async () => ({
				tabId: "tab-1",
				url: "http://localhost:3000/",
				title: "Local App",
				tree: '- e1 button "Login"',
			}),
			agentScreenshot: async () => ({
				tabId: "tab-1",
				url: "http://localhost:3000/",
				mimeType: "image/jpeg",
				data: "anBn",
			}),
			agentClick: async (input: { sessionId: string; workspaceId: string; uid: string }) => {
				recorded.click = input;
			},
			agentFill: async () => undefined,
			agentEvaluate: async () => ({ ok: 1 }),
			agentConsole: async () => ({
				tabId: "tab-1",
				messages: [{ type: "error", text: "Boom", timestamp: 123 }],
			}),
			agentCdp: async () => ({ root: {} }),
		} as unknown as BuiltinBrowserHost;

		const source = createBuiltinBrowserAgentToolSource(host);
		const registered = source.tools.get(BUILTIN_BROWSER_TOOL_NAME);
		expect(registered).toBeTruthy();
		expect(registered?.definition.scope_use).toEqual(["project", "conversation"]);

		const ctx = createFakeContext("session-42", "/repo/app");
		const nav = await registered!.definition.execute(
			"call-1",
			{ action: "navigate", url: "http://localhost:3000/" },
			undefined,
			undefined,
			ctx,
		);
		expect(recorded.navigate).toMatchObject({
			sessionId: "session-42",
			workspaceId: "/repo/app",
			url: "http://localhost:3000/",
		});
		expect((nav.content[0] as { text: string }).text).toContain("http://localhost:3000/");

		const snap = await registered!.definition.execute("call-2", { action: "snapshot" }, undefined, undefined, ctx);
		expect((snap.content[0] as { text: string }).text).toContain('e1 button "Login"');

		const shot = await registered!.definition.execute(
			"call-3",
			{ action: "screenshot", fullPage: true },
			undefined,
			undefined,
			ctx,
		);
		expect(shot.content).toHaveLength(2);
		expect(shot.content[1]).toEqual({ type: "image", mimeType: "image/jpeg", data: "anBn" });

		await registered!.definition.execute("call-4", { action: "click", uid: "e1" }, undefined, undefined, ctx);
		expect(recorded.click).toMatchObject({
			sessionId: "session-42",
			workspaceId: "/repo/app",
			uid: "e1",
		});

		const consoleOut = await registered!.definition.execute(
			"call-5",
			{ action: "console", limit: 10 },
			undefined,
			undefined,
			ctx,
		);
		expect((consoleOut.content[0] as { text: string }).text).toContain("Boom");

		const aborted = new AbortController();
		aborted.abort();
		await expect(
			registered!.definition.execute("call-6", { action: "snapshot" }, aborted.signal, undefined, ctx),
		).rejects.toThrow(/aborted/i);
	});
});
