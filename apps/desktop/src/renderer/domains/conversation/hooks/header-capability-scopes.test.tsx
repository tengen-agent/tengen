// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import {
	activityPanelOpenAtom,
	activityPanelTabByProjectAtom,
	backgroundTasksBySessionAtom,
	focusedBackgroundTaskAtom,
	hiddenActivityTabsAtom,
	mcpTasksBySessionAtom,
	subagentsBySessionAtom,
} from "@shared/store/atoms";
import type { RuntimeSandboxGrantInfo } from "@tengen/runtime-core";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useInputBarBackgroundTasksModel } from "../components/input-bar/useInputBarBackgroundTasksModel";
import { useSandboxGrantsBadgeModel } from "./useSandboxGrantsBadgeModel";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string, values?: { count?: number }) => `${key}:${values?.count ?? ""}` }),
}));

const RUNTIME_IDS = ["runtime-a", "runtime-b"] as const;

function grant(runtimeId: string, id: string, createdAt: number): RuntimeSandboxGrantInfo {
	return {
		id,
		sessionId: runtimeId,
		toolName: `tool-${id}`,
		capability: "file.read",
		grantRoot: "/workspace",
		firstTarget: "/workspace/file.ts",
		createdAt,
	};
}

const recordedActions = {
	stopped: [] as string[],
	clearedBg: [] as string[],
	clearedMcp: [] as string[],
};

beforeEach(() => {
	recordedActions.stopped = [];
	recordedActions.clearedBg = [];
	recordedActions.clearedMcp = [];
	Object.assign(window, {
		tengen: {
			session: {
				listSandboxGrants: vi.fn(async (runtimeId: string) => [grant(runtimeId, `grant-${runtimeId}`, Date.now())]),
				revokeSandboxGrant: vi.fn(async () => {}),
				revokeAllSandboxGrants: vi.fn(async () => {}),
				killBackgroundTask: async (runtimeId: string, id: string) => {
					recordedActions.stopped.push(`bash:${runtimeId}:${id}`);
					return true;
				},
				interruptSubagent: async (runtimeId: string, id: string) => {
					recordedActions.stopped.push(`subagent:${runtimeId}:${id}`);
					return true;
				},
				cancelMcpTask: async (id: string) => {
					recordedActions.stopped.push(`mcp:${id}`);
					return true;
				},
				clearFinishedBackgroundTasks: async (runtimeId: string) => {
					recordedActions.clearedBg.push(runtimeId);
					return 0;
				},
				clearFinishedMcpTasks: async (runtimeId: string) => {
					recordedActions.clearedMcp.push(runtimeId);
					return 0;
				},
			},
		},
	});
});

describe("header & input-bar capability scopes", () => {
	it("aggregates bash, subagent, and MCP background work across Runtimes, reveals hidden tab on select, and routes stop/clear to owning Runtimes", () => {
		const store = createStore();
		store.set(hiddenActivityTabsAtom, new Map([["team-workspace", ["background-tasks"]]]));
		store.set(
			backgroundTasksBySessionAtom,
			new Map([
				[
					"runtime-a",
					[
						{
							id: "task-a",
							command: "npm run dev",
							cwd: "/w",
							status: "running",
							outputFile: "",
							exitCode: undefined,
							startedAt: 100,
							tail: "",
						},
					],
				],
				[
					"runtime-b",
					[
						{
							id: "task-b",
							command: "go test ./...",
							cwd: "/w",
							status: "completed",
							outputFile: "",
							exitCode: 0,
							startedAt: 300,
							endedAt: 500,
							tail: "",
						},
					],
				],
			]),
		);
		store.set(
			subagentsBySessionAtom,
			new Map([
				[
					"runtime-b",
					[
						{
							id: "sub-b",
							taskName: "review-code",
							path: "",
							agentType: "worker",
							status: "running",
							task: "check diffs",
							parentSessionId: "runtime-b",
							startedAt: 200,
							generation: 1,
						},
					],
				],
			]),
		);
		store.set(
			mcpTasksBySessionAtom,
			new Map([
				[
					"runtime-a",
					[
						{
							id: "mcp-1",
							sessionId: "runtime-a",
							toolCallId: "tool-mcp-1",
							serverName: "github",
							toolName: "run_checks",
							status: "working",
							createdAt: new Date(250).toISOString(),
							lastUpdatedAt: new Date(250).toISOString(),
						},
					],
				],
			]),
		);
		const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
		const { result } = renderHook(() => useInputBarBackgroundTasksModel(RUNTIME_IDS, "team-workspace"), { wrapper });

		expect(result.current).not.toBeNull();
		expect(result.current?.activeCount).toBe(3);
		expect(result.current?.finishedCount).toBe(1);
		// 活跃任务置顶（按开始时间倒序），已结束任务排在后面。
		expect(result.current?.items.map((item) => `${item.kind}:${item.id}`)).toEqual([
			"mcp:mcp-1",
			"subagent:sub-b",
			"bash:task-a",
			"bash:task-b",
		]);

		act(() => result.current?.onStopTask("task-a", "bash"));
		act(() => result.current?.onStopTask("sub-b", "subagent"));
		act(() => result.current?.onStopTask("mcp-1", "mcp"));
		expect(recordedActions.stopped).toEqual([
			"bash:runtime-a:task-a",
			"subagent:runtime-b:sub-b",
			"mcp:mcp-1",
		]);

		act(() => result.current?.onClearFinished());
		expect(recordedActions.clearedBg).toEqual(["runtime-a", "runtime-b"]);
		expect(recordedActions.clearedMcp).toEqual(["runtime-a", "runtime-b"]);

		// 选中具体任务才打开侧边栏、恢复被隐藏的 tab，并写入聚焦定位请求。
		expect(store.get(activityPanelOpenAtom)).toBe(false);
		act(() => result.current?.onSelectTask("sub-b", "subagent"));
		expect(store.get(activityPanelOpenAtom)).toBe(true);
		expect(store.get(activityPanelTabByProjectAtom).get("team-workspace")).toBe("background-tasks");
		expect(store.get(hiddenActivityTabsAtom).get("team-workspace")).toEqual([]);
		expect(store.get(focusedBackgroundTaskAtom)?.key).toBe("subagent:sub-b");
	});

	it("lists and revokes grants against the Runtime that owns each grant", async () => {
		const { result, unmount } = renderHook(() => useSandboxGrantsBadgeModel(RUNTIME_IDS));

		await waitFor(() => expect(result.current?.count).toBe(2));
		act(() => result.current?.onRevoke("runtime-b:grant-runtime-b"));
		await waitFor(() =>
			expect(window.tengen.session.revokeSandboxGrant).toHaveBeenCalledWith("runtime-b", "grant-runtime-b"),
		);

		act(() => result.current?.onRevokeAll());
		await waitFor(() => expect(window.tengen.session.revokeAllSandboxGrants).toHaveBeenCalledTimes(2));
		expect(window.tengen.session.revokeAllSandboxGrants).toHaveBeenCalledWith("runtime-a");
		expect(window.tengen.session.revokeAllSandboxGrants).toHaveBeenCalledWith("runtime-b");
		unmount();
	});

	it("keeps grants from healthy Runtimes when another Runtime is unavailable", async () => {
		vi.mocked(window.tengen.session.listSandboxGrants).mockImplementation(async (runtimeId) => {
			if (runtimeId === "runtime-a") throw new Error("runtime unavailable");
			return [grant(runtimeId, `grant-${runtimeId}`, Date.now())];
		});

		const { result, unmount } = renderHook(() => useSandboxGrantsBadgeModel(RUNTIME_IDS));

		await waitFor(() => expect(result.current?.count).toBe(1));
		expect(result.current?.grants[0]?.id).toBe("runtime-b:grant-runtime-b");
		unmount();
	});
});
