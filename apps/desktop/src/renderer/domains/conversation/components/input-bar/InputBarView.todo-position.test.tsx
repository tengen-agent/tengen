// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InputBarModel } from "./types";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) => {
			if (key === "inputBar.todo.trigger") return "待办";
			if (key === "inputBar.todo.allDone") return "全部完成";
			if (key === "inputBar.todo.panelTitle") return "待办清单";
			if (key === "inputBar.todo.openPanel") return "在面板中打开";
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
});
