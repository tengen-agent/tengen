// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InputBarModel } from "./types";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => {
			if (key === "inputBar.todo.trigger") return "待办";
			if (key === "inputBar.todo.allDone") return "全部完成";
			if (key === "inputBar.todo.panelTitle") return "待办清单";
			if (key === "inputBar.todo.openPanel") return "在面板中打开";
			if (key === "inputBar.backgroundTasks.trigger") return "后台任务";
			if (key === "inputBar.backgroundTasks.summaryRunning") return `后台任务 · ${values?.count} 运行中`;
			if (key === "inputBar.backgroundTasks.summaryFinished") return `后台任务 · ${values?.count}`;
			if (key === "inputBar.backgroundTasks.summaryFailed") return `后台任务 · ${values?.count} 失败`;
			if (key === "inputBar.backgroundTasks.tooltipRunning") {
				return `${values?.active} 个后台任务运行中（共 ${values?.total} 个）`;
			}
			if (key === "inputBar.backgroundTasks.tooltipFinished") return `共 ${values?.total} 个后台任务，点击查看列表`;
			if (key === "inputBar.backgroundTasks.panelTitle") return "后台任务";
			if (key === "inputBar.backgroundTasks.panelSummaryRunning") {
				return `${values?.active} 运行中 · 共 ${values?.total}`;
			}
			if (key === "inputBar.backgroundTasks.panelSummaryAll") return `共 ${values?.total} 个`;
			if (key === "inputBar.backgroundTasks.clearFinished") return "清除已结束";
			if (key === "inputBar.backgroundTasks.stop") return "终止";
			return key;
		},
	}),
}));

vi.mock("./editor/InputEditor", () => ({
	InputEditor: () => <div data-testid="mock-input-editor" />,
}));

vi.mock("./InputBarDrawer", () => ({
	InputBarDrawer: () => null,
}));

vi.mock("./InputBarAttachmentPreview", () => ({
	InputBarAttachmentPreview: () => null,
}));

vi.mock("./InputBarBackground", () => ({
	InputBarBackground: () => null,
}));

vi.mock("../ActionButtonBar", () => ({
	ActionButtonBar: () => null,
}));

vi.mock("../AtPanel", () => ({
	AtPanel: () => null,
}));

import { InputBarView } from "./InputBarView";

afterEach(cleanup);

function createModel(overrides: Partial<InputBarModel> = {}): InputBarModel {
	return {
		contentWidth: "message",
		dropZone: {
			dragKind: null,
			enabled: true,
			labels: {
				releaseToRef: "Release",
				internalRef: "Internal",
				externalRef: "External",
			},
			onDragEnter: vi.fn(),
			onDragLeave: vi.fn(),
			onDragOver: vi.fn(),
			onDrop: vi.fn(),
		},
		isStreaming: false,
		pendingQuestion: undefined,
		pendingMcpElicitation: undefined,
		imageAttachments: [],
		activeActions: [],
		appshotAttachment: null,
		hasSession: true,
		canSend: false,
		isEmpty: true,
		showPlaceholder: false,
		hasCapsules: false,
		effectiveCwd: "",
		placeholderTexts: [""],
		placeholderRotating: false,
		isFocused: false,
		drawerItems: [],
		drawerActiveTab: null,
		todo: {
			items: [
				{ id: 1, content: "核对变更门禁", status: "done" },
				{ id: 2, content: "添加版本回归测试并同步后端常量", status: "in_progress" },
				{ id: 3, content: "检查最终差异", status: "pending" },
			],
			onOpenPanel: vi.fn(),
		},
		backgroundTasks: null,
		goal: null,
		bottomPanelPills: null,
		speechInput: null,
		hasPromptAttachment: false,
		pendingMessageEdit: false,
		pendingEditHint: "",
		cancelPendingEditLabel: "",
		contextMenu: null,
		editor: { namespace: "test-editor" },
		leadingTools: [],
		trailingTools: [],
		sendBehavior: "direct",
		labels: {
			capsule: {
				removeImage: "移除图片",
				removeDefault: "移除",
				removeTooltip: (path: string) => `移除 ${path}`,
				activeGroup: (count: number) => `${count} 个插件`,
			},
			permission: {
				deny: "拒绝",
				allow: "允许",
				allowSession: "本次会话允许",
			},
			toolbar: {
				skills: "技能",
				addImage: "添加图片",
				attachFile: "附加文件",
				queue: "队列",
			},
		},
		actions: {
			setFocused: vi.fn(),
			setDrawerActiveTab: vi.fn(),
			handleEnter: vi.fn(() => false),
			handleContextMenu: vi.fn(),
			removeImage: vi.fn(),
			openImagePreview: vi.fn(),
			removePromptAttachment: vi.fn(),
			removeAppshot: vi.fn(),
			handleSelectImages: vi.fn(async () => undefined),
			handleSelectFiles: vi.fn(async () => undefined),
			handleSend: vi.fn(),
			handleAbort: vi.fn(async () => undefined),
			cancelPendingEdit: vi.fn(),
		},
		...overrides,
	};
}

function renderInputBar(model: InputBarModel, children?: ReactNode) {
	return render(<InputBarView model={model}>{children}</InputBarView>);
}

describe("InputBarView todo position", () => {
	it("renders the todo status bar above the input editor and omits it from the bottom status row", () => {
		const { container } = renderInputBar(createModel());

		const todoRow = container.querySelector("[data-input-bar-todo-row]");
		const editor = screen.getByTestId("mock-input-editor");
		const todoTrigger = screen.getByRole("button", { name: "待办" });

		expect(todoRow).not.toBeNull();
		expect(todoRow?.contains(todoTrigger)).toBe(true);
		expect(Boolean(todoRow!.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
		expect(container.querySelector("[data-input-bar-status-row]")).toBeNull();
		expect(todoTrigger.textContent).toContain("1/3");
		expect(todoTrigger.textContent).toContain("添加版本回归测试并同步后端常量");
	});

	it("renders background tasks on the top-right row alongside todo and above the editor", () => {
		const { container } = renderInputBar(
			createModel({
				backgroundTasks: {
					items: [
						{
							kind: "bash",
							id: "b1",
							title: "go test ./server/...",
							titleIsCode: true,
							kindLabel: "bash",
							statusLabel: "运行中",
							statusIcon: "icon-[solar--refresh-linear] animate-spin",
							statusClassName: "text-emerald-400",
							durationLabel: "8 秒",
							active: true,
							failed: false,
						},
					],
					activeCount: 1,
					failedCount: 0,
					finishedCount: 0,
					onSelectTask: vi.fn(),
					onStopTask: vi.fn(),
					onClearFinished: vi.fn(),
				},
			}),
		);

		const topRow = container.querySelector("[data-input-bar-top-status-row]");
		const todoRow = container.querySelector("[data-input-bar-todo-row]");
		const bgSlot = container.querySelector("[data-input-bar-background-tasks]");
		const editor = screen.getByTestId("mock-input-editor");
		const bgTrigger = screen.getByRole("button", { name: "后台任务" });

		expect(topRow).not.toBeNull();
		expect(topRow?.contains(todoRow)).toBe(true);
		expect(topRow?.contains(bgSlot)).toBe(true);
		expect(bgSlot?.contains(bgTrigger)).toBe(true);
		expect(Boolean(todoRow!.compareDocumentPosition(bgSlot!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
		expect(Boolean(topRow!.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
		expect(bgTrigger.textContent).toContain("后台任务 · 1 运行中");
	});

	it("renders background tasks alone above the editor when there are no todo items", () => {
		const { container } = renderInputBar(
			createModel({
				todo: null,
				backgroundTasks: {
					items: [
						{
							kind: "bash",
							id: "b2",
							title: "pnpm build",
							titleIsCode: true,
							kindLabel: "bash",
							statusLabel: "已完成",
							statusIcon: "icon-[solar--check-circle-linear]",
							statusClassName: "text-emerald-400",
							durationLabel: "12 秒",
							active: false,
							failed: false,
						},
					],
					activeCount: 0,
					failedCount: 0,
					finishedCount: 1,
					onSelectTask: vi.fn(),
					onStopTask: vi.fn(),
					onClearFinished: vi.fn(),
				},
			}),
		);

		expect(container.querySelector("[data-input-bar-todo-row]")).toBeNull();
		expect(screen.getByRole("button", { name: "后台任务" }).textContent).toContain("后台任务 · 1");
	});
});
