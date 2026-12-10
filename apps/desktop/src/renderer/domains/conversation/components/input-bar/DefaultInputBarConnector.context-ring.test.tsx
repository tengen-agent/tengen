// @vitest-environment jsdom

import { activeSessionAtom, chatDisplayPreferencesAtom, contextUsageAtom } from "@shared/store/atoms";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key, i18n: { language: "zh", resolvedLanguage: "zh" } }),
}));

vi.mock("@domains/bottom-panel/hooks/useBottomPanelPills", () => ({
	useBottomPanelPills: () => [],
}));

vi.mock("@tengen-agent/theme-ui/chat/MessageInputView", () => ({
	MessageInput: {
		ToolbarLeading: ({ children }: { children: ReactNode }) => <div>{children}</div>,
		ToolbarTrailing: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	},
}));

vi.mock("../InputBar", () => ({
	InputBar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("./PluginComposerActions", () => ({
	PluginComposerActions: () => null,
}));

vi.mock("../ModelSelector", () => ({
	ModelSelector: () => null,
}));

vi.mock("../ExecutionModeSelector", () => ({
	ExecutionModeSelector: () => null,
}));

vi.mock("../SendButton", () => ({
	SendButton: () => <button type="button">send</button>,
}));

vi.mock("./useInputBarAttachmentModel", () => ({
	useInputBarAttachmentModel: () => ({
		cancelPendingEdit: vi.fn(),
		handleSelectFiles: vi.fn(),
		handleSelectImages: vi.fn(),
		openImagePreview: vi.fn(),
		removeAppshot: vi.fn(),
		removeImage: vi.fn(),
		removePromptAttachment: vi.fn(),
	}),
}));

vi.mock("./useInputBarContextMenuModel", () => ({
	useInputBarContextMenuModel: () => ({ contextMenu: null, onContextMenu: vi.fn() }),
}));

vi.mock("./useInlinePromptSuggestion", () => ({
	useInlinePromptSuggestion: () => ({ visible: false, suggestion: undefined, handleKeyDown: () => false }),
}));

vi.mock("./useInputBarTriggerModel", () => ({
	useInputBarTriggerModel: () => ({
		atFilter: "",
		atOpen: false,
		drawerActiveTab: null,
		handleAbort: vi.fn(),
		handleAtClose: vi.fn(),
		handleAtSelect: vi.fn(),
		handleConnectorSelect: vi.fn(),
		handleEnter: vi.fn(),
		handlePlusClick: vi.fn(),
		handleSend: vi.fn(),
		handleSlashClose: vi.fn(),
		handleSlashSelect: vi.fn(),
		handleTriggerChange: vi.fn(),
		isFocused: false,
		openTodoPanel: vi.fn(),
		setDrawerActiveTab: vi.fn(),
		setIsFocused: vi.fn(),
		slashFilter: "",
		slashOpen: false,
		slashVisible: false,
	}),
}));

vi.mock("./useSpeechInput", () => ({
	useSpeechInput: () => null,
}));

vi.mock("../../hooks/useSessionDropZoneModel", () => ({
	useSessionDropZoneModel: () => ({
		dragKind: null,
		enabled: false,
		labels: { releaseToRef: "", internalRef: "", externalRef: "" },
		onDragEnter: vi.fn(),
		onDragLeave: vi.fn(),
		onDragOver: vi.fn(),
		onDrop: vi.fn(),
	}),
}));

vi.mock("../useInputActionBarModel", () => ({
	useInputActionBarModel: () => ({ builtins: [], items: [], actions: { toggleItem: vi.fn() } }),
}));

vi.mock("../../hooks/useConversationModeSelectorModel", () => ({
	useConversationModeSelectorModel: () => ({}),
}));

vi.mock("../../hooks/useExecutionModeSelectorModel", () => ({
	useDefaultExecutionModeSelectorModel: () => ({}),
}));

vi.mock("../../hooks/usePlanModeModel", () => ({
	usePlanModeModel: () => ({ handleKeyDown: () => false }),
}));

vi.mock("../../hooks/useGoalModeModel", () => ({
	useGoalModeModel: () => ({
		busy: false,
		clear: vi.fn(),
		composing: false,
		pause: vi.fn(),
		resume: vi.fn(),
		setComposing: vi.fn(),
		state: null,
		submitDraft: vi.fn(),
	}),
}));

import { DefaultInputBarConnector } from "./DefaultInputBarConnector";

afterEach(cleanup);

describe("DefaultInputBarConnector context ring session guard", () => {
	it("无 activeSession（新会话页）时不渲染上下文进度环，绑定会话后正常显示", () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, { showContextPercent: true });
		store.set(activeSessionAtom, null);
		store.set(contextUsageAtom, {
			percent: 60,
			contextTokens: 60_000,
			contextWindow: 100_000,
		});

		render(
			<Provider store={store}>
				<DefaultInputBarConnector
					cwdOverride="C:/workspace"
					onSend={vi.fn(async () => undefined)}
					onAbort={vi.fn(async () => undefined)}
				/>
			</Provider>,
		);

		expect(screen.queryByText("60%")).toBeNull();

		act(() => {
			store.set(activeSessionAtom, {
				cwd: "C:/workspace",
				sessionPath: "C:/sessions/a.jsonl",
				runtimeId: "runtime-a",
			});
		});

		expect(screen.getByText("60%")).toBeTruthy();
	});
});
