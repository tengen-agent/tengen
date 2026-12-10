// @vitest-environment jsdom
import { chatDisplayPreferencesAtom, DEFAULT_CHAT_DISPLAY_PREFERENCES } from "@shared/store/atoms";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SendInteractionContext } from "./types";

const shortcuts = vi.hoisted(() => ({ steer: "mod+enter" }));

vi.mock("@shared/hooks/useShortcuts", () => ({
	useEffectiveShortcut: () => shortcuts.steer,
}));
vi.mock("@shared/lib/platform", async (importOriginal) => ({
	...(await importOriginal<typeof import("@shared/lib/platform")>()),
	isMac: false,
}));
vi.mock("./editor/inputEditorHandle", () => ({
	focusInputEditor: () => undefined,
	insertConnectorToken: () => undefined,
	insertFileToken: () => undefined,
	insertImageToken: () => undefined,
	insertSkillToken: () => undefined,
}));
vi.mock("./useInputBarPanelModel", () => ({
	useInputBarPanelModel: () => ({
		drawerActiveTab: null,
		setDrawerActiveTab: () => undefined,
		openTodoPanel: () => undefined,
	}),
}));

const { useInputBarTriggerModel } = await import("./useInputBarTriggerModel");

beforeEach(() => {
	shortcuts.steer = "mod+enter";
});

afterEach(cleanup);

function setup({
	sendKey = "enter",
	isStreaming = false,
	canSend = true,
}: {
	readonly sendKey?: "enter" | "mod+enter";
	readonly isStreaming?: boolean;
	readonly canSend?: boolean;
} = {}) {
	const store = createStore();
	store.set(chatDisplayPreferencesAtom, { ...DEFAULT_CHAT_DISPLAY_PREFERENCES, sendKey });
	const sent: Array<{ overrideText?: string; streamingBehavior?: SendInteractionContext["streamingBehavior"] }> = [];
	const onSend = async (overrideText?: string, context?: SendInteractionContext) => {
		sent.push({ overrideText, streamingBehavior: context?.streamingBehavior });
	};
	const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
	const hook = renderHook(
		() =>
			useInputBarTriggerModel({
				hasSession: true,
				isStreaming,
				isEmpty: false,
				canSend,
				activeSession: { cwd: "/work", runtimeId: "rt-1" },
				focusInputRequest: 0,
				onSend,
				onAbort: async () => undefined,
			}),
		{ wrapper },
	);
	return { ...hook, sent, store };
}

describe("useInputBarTriggerModel sendKey preference", () => {
	it("sends on plain Enter and steers on Ctrl+Enter when sendKey is enter", () => {
		const { result, sent } = setup({ sendKey: "enter", isStreaming: true, canSend: false });

		let handled = false;
		act(() => {
			handled = result.current.handleEnter(new KeyboardEvent("keydown", { key: "Enter" }));
		});
		expect(handled).toBe(true);
		expect(sent).toEqual([{ overrideText: undefined, streamingBehavior: "followUp" }]);

		act(() => {
			handled = result.current.handleEnter(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
		});
		expect(handled).toBe(true);
		expect(sent).toEqual([
			{ overrideText: undefined, streamingBehavior: "followUp" },
			{ overrideText: undefined, streamingBehavior: "steer" },
		]);
	});

	it("leaves plain Enter for newline and sends on Ctrl+Enter when sendKey is mod+enter", () => {
		const { result, sent } = setup({ sendKey: "mod+enter" });

		let handled = true;
		act(() => {
			handled = result.current.handleEnter(new KeyboardEvent("keydown", { key: "Enter" }));
		});
		expect(handled).toBe(false);
		expect(sent).toEqual([]);

		act(() => {
			handled = result.current.handleEnter(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
		});
		expect(handled).toBe(true);
		expect(sent).toEqual([{ overrideText: undefined, streamingBehavior: "followUp" }]);
	});

	it("keeps streaming mod+enter as followUp when steer uses default mod+enter, and honors custom steer shortcuts", () => {
		const defaultSteer = setup({ sendKey: "mod+enter", isStreaming: true, canSend: false });
		act(() => {
			defaultSteer.result.current.handleEnter(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
		});
		expect(defaultSteer.sent).toEqual([{ overrideText: undefined, streamingBehavior: "followUp" }]);

		shortcuts.steer = "alt+enter";
		const customSteer = setup({ sendKey: "mod+enter", isStreaming: true, canSend: false });
		let handled = false;
		act(() => {
			handled = customSteer.result.current.handleEnter(new KeyboardEvent("keydown", { key: "Enter", altKey: true }));
		});
		expect(handled).toBe(true);
		expect(customSteer.sent).toEqual([{ overrideText: undefined, streamingBehavior: "steer" }]);
	});
});
