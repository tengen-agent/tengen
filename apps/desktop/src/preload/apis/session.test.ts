import type { IpcRenderer } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createSessionApi } from "./session.js";

describe("createSessionApi trace propagation", () => {
	it("仅查询指定项目下的会话访问能力，不请求历史列表", async () => {
		const access = { readHistory: true, resume: false, rename: false, delete: false };
		const invoke = vi.fn(async () => access);
		const session = createSessionApi({ invoke } as unknown as IpcRenderer).session;
		await expect(session.resolveSessionAccess("ssh://h/srv/project", "C:/sessions/file.jsonl")).resolves.toEqual(
			access,
		);
		expect(invoke.mock.calls).toEqual([
			["tengen:session:resolve-access", "ssh://h/srv/project", "C:/sessions/file.jsonl"],
		]);
	});

	it("forwards the same correlation envelope for create and prompt", async () => {
		const invoke = vi.fn(async () => undefined);
		const ipc = { invoke } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;
		const traceContext = { interactionId: "00000000-0000-4000-8000-000000000001" };

		await session.create({ cwd: "C:/workspace" }, "conversation", traceContext);
		await session.prompt("session-1", { text: "hello" }, traceContext);

		expect(invoke).toHaveBeenNthCalledWith(
			1,
			"tengen:session:create",
			{ cwd: "C:/workspace" },
			"conversation",
			traceContext,
		);
		expect(invoke).toHaveBeenNthCalledWith(2, "tengen:session:prompt", "session-1", { text: "hello" }, traceContext);
	});

	it("exposes MCP Task snapshot, cancellation and cleanup channels", async () => {
		const invoke = vi.fn(async () => undefined);
		const ipc = { invoke } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.listMcpTasks("session-1");
		await session.cancelMcpTask("task-record-1");
		await session.clearFinishedMcpTasks("session-1");

		expect(invoke).toHaveBeenNthCalledWith(1, "tengen:session:mcp-tasks-list", "session-1");
		expect(invoke).toHaveBeenNthCalledWith(2, "tengen:session:mcp-tasks-cancel", "task-record-1");
		expect(invoke).toHaveBeenNthCalledWith(3, "tengen:session:mcp-tasks-clear-finished", "session-1");
	});

	it("resumes after a failed reply through its own channel instead of the plain continue path", async () => {
		const ipc = { invoke: async (...args: unknown[]) => args } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await expect(session.resumeSubagentAfterFailure("session-1", "child-2", 3)).resolves.toEqual([
			"tengen:session:subagent-resume-after-failure",
			"session-1",
			"child-2",
			3,
		]);
		await expect(session.resumeAfterFailure("session-1")).resolves.toEqual([
			"tengen:session:resume-after-failure",
			"session-1",
		]);
	});

	it("exposes queued context compaction without using the interrupting prompt path", async () => {
		const invoke = vi.fn(async () => ({ status: "queued", id: "compact-1", pendingCount: 1 }));
		const ipc = { invoke } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.queueContextCompaction("session-1");

		expect(invoke).toHaveBeenCalledWith("tengen:session:queue-context-compaction", "session-1");
	});

	it("安全停止与强制中断携带目标回合，并兼容无条件中断", async () => {
		const invoke = vi.fn(async () => "requested");
		const session = createSessionApi({ invoke } as unknown as IpcRenderer).session;
		await expect(session.requestStopAtCheckpoint("s1", "t1")).resolves.toBe("requested");
		await session.abort("s1", "t1");
		await session.abort("s1");
		expect(invoke.mock.calls).toEqual([
			["tengen:session:request-stop-at-checkpoint", "s1", "t1"],
			["tengen:session:abort", "s1", "t1"],
			["tengen:session:abort", "s1"],
		]);
	});

	it("exposes queue send-now, recall, and remove channels", async () => {
		const invoke = vi.fn(async () => null);
		const ipc = { invoke } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.sendQueuedMessageNow("session-1", "q-1");
		await session.recallQueuedMessage("session-1", "q-2");
		await session.removeQueuedMessage("session-1", "q-3");

		expect(invoke.mock.calls).toEqual([
			["tengen:session:queue-send-now", "session-1", "q-1"],
			["tengen:session:queue-recall", "session-1", "q-2"],
			["tengen:session:queue-remove", "session-1", "q-3"],
		]);
	});

	it("exposes goal lifecycle channels", async () => {
		const invoke = vi.fn(async () => undefined);
		const ipc = { invoke } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.getGoalState("session-1");
		const request = { text: "Ship", messageId: "user-1", modelKey: "test/model", reasoning: "high" };
		await session.startGoal("session-1", request);
		await session.pauseGoal("session-1", "goal-1");
		await session.resumeGoal("session-1", "goal-1");
		await session.clearGoal("session-1", "goal-1");

		expect(invoke.mock.calls).toEqual([
			["tengen:session:goal-get-state", "session-1"],
			["tengen:session:goal-start", "session-1", request],
			["tengen:session:goal-pause", "session-1", "goal-1"],
			["tengen:session:goal-resume", "session-1", "goal-1"],
			["tengen:session:goal-clear", "session-1", "goal-1"],
		]);
	});

	it("exposes the MCP Apps surface proxy channels", async () => {
		const invoke = vi.fn(async () => undefined);
		const ipc = { invoke } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.getMcpAppSurface("surface-1");
		await session.callMcpAppTool({ surfaceId: "surface-1", name: "refresh", arguments: { page: 1 } });
		await session.readMcpAppResource({ surfaceId: "surface-1", uri: "ui://data" });
		await session.releaseMcpAppSurface("surface-1");

		expect(invoke).toHaveBeenNthCalledWith(1, "tengen:session:mcp-app-surface-get", "surface-1");
		expect(invoke).toHaveBeenNthCalledWith(2, "tengen:session:mcp-app-call-tool", {
			surfaceId: "surface-1",
			name: "refresh",
			arguments: { page: 1 },
		});
		expect(invoke).toHaveBeenNthCalledWith(3, "tengen:session:mcp-app-read-resource", {
			surfaceId: "surface-1",
			uri: "ui://data",
		});
		expect(invoke).toHaveBeenNthCalledWith(4, "tengen:session:mcp-app-release", "surface-1");
	});

	it("forwards session search requests through the dedicated channel", async () => {
		const invoke = vi.fn(async () => "search-1");
		const ipc = { invoke, on: vi.fn(), removeListener: vi.fn() } as unknown as IpcRenderer;
		const session = createSessionApi(ipc).session;

		await session.searchSessions({ query: "release plan", limit: 20 }, vi.fn());

		expect(invoke).toHaveBeenCalledWith("tengen:session:search-sessions", expect.any(String), {
			query: "release plan",
			limit: 20,
		});
	});
});
