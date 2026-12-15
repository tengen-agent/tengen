// @vitest-environment jsdom

import {
	activeSessionAtom,
	activeSessionStreamingAtom,
	conversationFeedAtom,
	createConversationFeedState,
	inputValueAtom,
} from "@shared/store/atoms";
import { applyQueueSnapshotAtom, turnStopsAtom } from "@shared/store/message-queue-atoms";
import { dismissToast, toastsAtom } from "@shared/store/toast-atoms";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InputBarSendAction } from "../components/input-bar/InputBarToolbar";
import { useInputBarSessionSource } from "../components/input-bar/useInputBarSources";
import { stopConversationTurn } from "./stop-conversation-turn";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@shared/i18n", () => ({ i18n: { t: (key: string) => key } }));

const store = getDefaultStore();
let request: AbortController;
const session = {
	requestStopAtCheckpoint: vi.fn(async (runtimeId: string, turnId: string): Promise<string> =>
		runtimeId === "a" && turnId === "turn-a" ? "requested" : "stale",
	),
	abort: vi.fn(async (runtimeId: string, turnId: string) => {
		if (runtimeId === "a" && turnId === "turn-a") request.abort();
	}),
};

function Toolbar() {
	const { isStreaming, isBlank, stopState } = useInputBarSessionSource();
	return (
		<InputBarSendAction
			canSend={!isStreaming && !isBlank}
			isStreaming={isStreaming}
			isEmpty={isBlank}
			stopState={stopState}
			queueTitle="排队"
			onAbort={stopConversationTurn}
			onSend={vi.fn()}
		/>
	);
}

function select(runtimeId: string, activeTurnId: string | null) {
	store.set(activeSessionAtom, { runtimeId, cwd: "/workspace", sessionPath: runtimeId });
	store.set(conversationFeedAtom, { ...createConversationFeedState(runtimeId), activeTurnId });
	store.set(activeSessionStreamingAtom, activeTurnId !== null);
}

beforeEach(() => {
	vi.clearAllMocks();
	request = new AbortController();
	vi.stubGlobal("tengen", { session });
	store.set(inputValueAtom, "");
	select("a", "turn-a");
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	store.set(turnStopsAtom, new Map());
	store.set(activeSessionAtom, null);
	store.set(conversationFeedAtom, createConversationFeedState());
	store.set(activeSessionStreamingAtom, false);
	store.set(inputValueAtom, "");
	for (const toast of store.get(toastsAtom)) dismissToast(toast.id);
});

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name: `sendButton.${name}` });

it("首次停止在途时仍能输入草稿、再次点击强制中断；迟到的确认不能撤掉强制状态", async () => {
	let confirmStop: (() => void) | undefined;
	const first = new Promise<string>((resolve) => {
		confirmStop = () => resolve("requested");
	});
	session.requestStopAtCheckpoint.mockReturnValueOnce(first);
	render(<Toolbar />);
	fireEvent.click(button("stopAtCheckpoint"));
	expect(request.signal.aborted).toBe(false);
	act(() => store.set(inputValueAtom, "未发送的草稿"));
	expect(button("forceStop").disabled).toBe(false);
	fireEvent.click(button("forceStop"));
	expect(request.signal.aborted).toBe(true);
	await act(async () => confirmStop?.());
	act(() => store.set(applyQueueSnapshotAtom, "a", { entries: [], paused: false, stopRequestedTurnId: "turn-a" }));
	expect(button("forcing").disabled).toBe(true);
	expect(button("forcing").getAttribute("aria-busy")).toBe("true");
	act(() => select("a", null));
	expect(button("sendMessage").disabled).toBe(false);
	expect(store.get(inputValueAtom)).toBe("未发送的草稿");
});

it("切回会话从队列快照恢复等待状态，旧回合事件不会升级新回合", async () => {
	render(<Toolbar />);
	act(() => store.set(applyQueueSnapshotAtom, "a", { paused: false, entries: [], stopRequestedTurnId: "turn-a" }));
	expect(button("forceStop").disabled).toBe(false);
	act(() => select("b", "turn-b"));
	expect(button("stopAtCheckpoint").disabled).toBe(false);
	act(() => select("a", "turn-a"));
	expect(button("forceStop").disabled).toBe(false);
	act(() => select("a", "next"));
	act(() => store.set(applyQueueSnapshotAtom, "a", { paused: false, entries: [], stopRequestedTurnId: "turn-a" }));
	fireEvent.click(button("stopAtCheckpoint"));
	await waitFor(() => expect(button("stopAtCheckpoint").disabled).toBe(false));
	expect(request.signal.aborted).toBe(false);
});

it("IPC 失败后提示错误，允许重试停止或再次强制中断", async () => {
	session.requestStopAtCheckpoint.mockRejectedValueOnce(new Error("disconnected"));
	render(<Toolbar />);
	fireEvent.click(button("stopAtCheckpoint"));
	await waitFor(() => expect(button("stopAtCheckpoint").disabled).toBe(false));
	expect(store.get(toastsAtom)[0]?.message).toBe("chat:sendButton.stopFailed");
	await act(async () => {
		fireEvent.click(button("stopAtCheckpoint"));
	});
	session.abort.mockRejectedValueOnce(new Error("disconnected"));
	fireEvent.click(button("forceStop"));
	await waitFor(() => expect(button("forceStop").disabled).toBe(false));
	fireEvent.click(button("forceStop"));
	expect(request.signal.aborted).toBe(true);
});
