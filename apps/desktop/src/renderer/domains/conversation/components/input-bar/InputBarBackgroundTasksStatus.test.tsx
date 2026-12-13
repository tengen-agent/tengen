// @vitest-environment jsdom
import {
	activityPanelOpenAtom,
	activityPanelTabByProjectAtom,
	backgroundTasksBySessionAtom,
	focusedBackgroundTaskAtom,
} from "@shared/store/atoms";
import { BackgroundTasksTabPanelView } from "@tengen-agent/theme-ui/activity/BackgroundTasksTabPanelView";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider, useAtomValue } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InputBarBackgroundTasksStatus } from "./InputBarBackgroundTasksStatus";
import { useInputBarBackgroundTasksModel } from "./useInputBarBackgroundTasksModel";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			const table: Record<string, string> = {
				"inputBar.backgroundTasks.trigger": "后台任务",
				"inputBar.backgroundTasks.panelTitle": "后台任务",
				"inputBar.backgroundTasks.clearFinished": "清除已结束",
				"inputBar.backgroundTasks.stop": "终止",
				"activityPanel.backgroundTasks.statusRunning": "运行中",
				"activityPanel.backgroundTasks.statusCompleted": "已完成",
				"activityPanel.backgroundTasks.statusFailed": "失败",
				"activityPanel.backgroundTasks.statusKilled": "已终止",
				"activityPanel.backgroundTasks.statusExited": "已退出",
				"activityPanel.backgroundTasks.detachedBadge": "后台进程",
			};
			if (key === "inputBar.backgroundTasks.summaryRunning") return `后台任务 · ${values?.count} 运行中`;
			if (key === "inputBar.backgroundTasks.summaryFinished") return `后台任务 · ${values?.count}`;
			if (key === "inputBar.backgroundTasks.summaryFailed") return `后台任务 · ${values?.count} 失败`;
			if (key === "inputBar.backgroundTasks.tooltipRunning") {
				return `${values?.active} 个后台任务运行中（共 ${values?.total} 个）`;
			}
			if (key === "inputBar.backgroundTasks.tooltipFinished") return `共 ${values?.total} 个后台任务，点击查看列表`;
			if (key === "inputBar.backgroundTasks.panelSummaryRunning") {
				return `${values?.active} 运行中 · 共 ${values?.total}`;
			}
			if (key === "inputBar.backgroundTasks.panelSummaryAll") return `共 ${values?.total} 个`;
			if (key === "activityPanel.backgroundTasks.durationSec") return `${values?.sec} 秒`;
			return table[key] ?? key;
		},
	}),
}));

afterEach(cleanup);

function ConnectedHarness({ runtimeId, workspaceId }: { readonly runtimeId: string; readonly workspaceId: string }) {
	const model = useInputBarBackgroundTasksModel([runtimeId], workspaceId);
	const panelOpen = useAtomValue(activityPanelOpenAtom);
	const focus = useAtomValue(focusedBackgroundTaskAtom);
	const tasksMap = useAtomValue(backgroundTasksBySessionAtom);
	const tasks = tasksMap.get(runtimeId) ?? [];

	return (
		<div>
			{model ? <InputBarBackgroundTasksStatus backgroundTasks={model} /> : null}
			{panelOpen ? (
				<div data-testid="activity-sidebar">
					<BackgroundTasksTabPanelView
						items={tasks.map((task) => ({
							kind: "bash" as const,
							id: task.id,
							command: task.command,
							status: task.status,
							tail: task.tail,
							statusIcon: "icon-[solar--refresh-linear]",
							statusLabel: task.status,
							statusClassName: "text-emerald-400",
							durationLabel: "2 秒",
						}))}
						emptyLabel="暂无后台任务"
						clearFinishedLabel={null}
						onClearFinished={() => undefined}
						stopLabel="终止"
						onStop={() => undefined}
						focusedItemKey={focus?.key ?? null}
						focusNonce={focus?.nonce}
					/>
				</div>
			) : null}
		</div>
	);
}

describe("InputBarBackgroundTasksStatus", () => {
	it("expands a compact list without opening the sidebar, stops a running task inline, clears finished tasks, and opens the sidebar focused on the clicked task", async () => {
		const user = userEvent.setup();
		const store = createStore();
		const runtimeId = "runtime-1";
		const workspaceId = "/workspace/app";
		const stopped: string[] = [];
		const cleared: string[] = [];
		const scrolledKeys: string[] = [];

		store.set(
			backgroundTasksBySessionAtom,
			new Map([
				[
					runtimeId,
					[
						{
							id: "b1",
							command: "go test ./server/...",
							cwd: workspaceId,
							status: "running",
							outputFile: "",
							exitCode: undefined,
							startedAt: Date.now() - 12_000,
							tail: "",
						},
						{
							id: "b2",
							command: "bun run build",
							cwd: workspaceId,
							status: "completed",
							outputFile: "",
							exitCode: 0,
							startedAt: Date.now() - 20_000,
							endedAt: Date.now() - 16_000,
							tail: "",
						},
					],
				],
			]),
		);

		Object.assign(window, {
			tengen: {
				session: {
					killBackgroundTask: async (rid: string, id: string) => {
						stopped.push(`${rid}:${id}`);
						return true;
					},
					interruptSubagent: async () => true,
					cancelMcpTask: async () => true,
					clearFinishedBackgroundTasks: async (rid: string) => {
						cleared.push(rid);
						return 1;
					},
					clearFinishedMcpTasks: async () => 0,
				},
			},
		});

		const originalScrollIntoView = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = function () {
			const key = this.getAttribute("data-background-task-key");
			if (key) scrolledKeys.push(key);
		};

		try {
			const { container } = render(
				<Provider store={store}>
					<ConnectedHarness runtimeId={runtimeId} workspaceId={workspaceId} />
				</Provider>,
			);

			const trigger = screen.getByRole("button", { name: "后台任务" });
			expect(trigger.textContent).toContain("后台任务 · 1 运行中");
			expect(screen.queryByTestId("activity-sidebar")).toBeNull();

			// 点击触发器只展开简易列表，不自动打开侧边栏。
			await user.click(trigger);
			expect(screen.queryByTestId("activity-sidebar")).toBeNull();
			expect(screen.getByText("1 运行中 · 共 2")).toBeTruthy();
			expect(screen.getByText("go test ./server/...")).toBeTruthy();
			expect(screen.getByText("bun run build")).toBeTruthy();

			// 运行中任务提供快捷终止按钮，点击不会误触打开侧边栏；已结束任务不显示终止按钮。
			const stopButtons = screen.getAllByRole("button", { name: /终止/ });
			expect(stopButtons).toHaveLength(1);
			await user.click(stopButtons[0]);
			expect(stopped).toEqual(["runtime-1:b1"]);
			expect(store.get(activityPanelOpenAtom)).toBe(false);

			// 清除已结束按钮直接触发清理。
			await user.click(screen.getByRole("button", { name: "清除已结束" }));
			expect(cleared).toEqual(["runtime-1"]);

			// 点击具体任务后打开侧边栏、切到 background-tasks 页签，并滚动高亮对应卡片。
			await user.click(screen.getByRole("button", { name: /bun run build/ }));
			expect(store.get(activityPanelOpenAtom)).toBe(true);
			expect(store.get(activityPanelTabByProjectAtom).get(workspaceId)).toBe("background-tasks");
			expect(store.get(focusedBackgroundTaskAtom)?.key).toBe("bash:b2");

			const target = container.querySelector('[data-background-task-key="bash:b2"]');
			const other = container.querySelector('[data-background-task-key="bash:b1"]');
			expect(target?.getAttribute("data-highlighted")).toBe("true");
			expect(other?.getAttribute("data-highlighted")).toBeNull();
			expect(scrolledKeys).toEqual(["bash:b2"]);
		} finally {
			Element.prototype.scrollIntoView = originalScrollIntoView;
		}
	});

	it("shows failure summary when no task is active and at least one task failed", () => {
		const store = createStore();
		const runtimeId = "runtime-fail";
		store.set(
			backgroundTasksBySessionAtom,
			new Map([
				[
					runtimeId,
					[
						{
							id: "b3",
							command: "go test ./broken",
							cwd: "/workspace",
							status: "failed",
							outputFile: "",
							exitCode: 1,
							startedAt: Date.now() - 5000,
							endedAt: Date.now() - 2000,
							tail: "",
						},
					],
				],
			]),
		);

		render(
			<Provider store={store}>
				<ConnectedHarness runtimeId={runtimeId} workspaceId="/workspace" />
			</Provider>,
		);

		expect(screen.getByRole("button", { name: "后台任务" }).textContent).toContain("后台任务 · 1 失败");
	});
});
