// @vitest-environment jsdom

import {
	activeSessionAtom,
	activeSessionStreamingAtom,
	goalStateBySessionAtom,
	inputValueAtom,
} from "@shared/store/atoms";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { CodingAgentGoalState } from "@tengen/coding-agent/session-extensions";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectedInputBarProps } from "../components/input-bar/types";
import { useGoalModeModel } from "./useGoalModeModel";
import { useSessionStateEvents } from "./useSessionStateEvents";

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@shared/store/toast-atoms", () => ({ showToast }));

const store = getDefaultStore();
const send = vi.fn<ConnectedInputBarProps["onSend"]>();

function useComposer() {
	return {
		model: useGoalModeModel(send),
		events: useSessionStateEvents({ activeSessionRef: { current: null }, syncDurableHistory: () => undefined }),
	};
}

describe("useGoalModeModel composer flow", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		send.mockReset();
		store.set(activeSessionAtom, { cwd: "/project", runtimeId: "runtime-1", sessionPath: "session.jsonl" });
		store.set(activeSessionStreamingAtom, false);
		store.set(goalStateBySessionAtom, {});
		store.set(inputValueAtom, "Ship goal mode");
		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: { session: { pauseGoal: vi.fn(), resumeGoal: vi.fn(), clearGoal: vi.fn() } },
		});
	});
	afterEach(cleanup);

	it.each(["complete", "paused", null] as const)("恢复回执不能覆盖更新的目标状态：%s", async (status) => {
		store.set(goalStateBySessionAtom, { "runtime-1": goal("paused") });
		const reply = deferred<CodingAgentGoalState>();
		vi.mocked(window.tengen.session.resumeGoal).mockReturnValue(reply.promise);
		const { result } = renderHook(useComposer);
		let submission: Promise<boolean> | undefined;
		act(() => { submission = result.current.model.resume(); });
		expect(result.current.model.busy).toBe(true);
		const observed = status ? goal(status) : null;
		act(() => {
			result.current.events("runtime-1", goalEvent("runtime-1", goal("active")));
			result.current.events("runtime-1", goalEvent("runtime-1", observed));
		});
		expect(result.current.model.busy).toBe(false);
		await act(async () => {
			reply.resolve(goal("active"));
			expect(await submission).toBe(true);
		});
		expect(result.current.model.state).toEqual(observed);
		expect(result.current.model.canCompose).toBe(status !== "paused");
		expect(send).not.toHaveBeenCalled();
	});

	it("新会话导航卸载输入框后，首发不覆盖目标事件或新草稿", async () => {
		store.set(activeSessionAtom, null);
		const reply = deferred<void>();
		send.mockReturnValue(reply.promise);
		const observer = renderHook(() =>
			useSessionStateEvents({ activeSessionRef: { current: null }, syncDurableHistory: () => undefined }),
		);
		const composer = renderHook(() => useGoalModeModel(send));
		act(() => composer.result.current.onToggleCompose());
		let submission: Promise<boolean> | undefined;
		act(() => { submission = composer.result.current.submitDraft(); });
		expect(send.mock.calls).toEqual([[undefined, { startGoal: true }]]);
		composer.unmount();
		store.set(inputValueAtom, "Follow-up typed while opening");
		act(() => observer.result.current("runtime-new", goalEvent("runtime-new", goal("complete"))));
		await act(async () => {
			reply.resolve();
			await submission;
		});
		expect(store.get(inputValueAtom)).toBe("Follow-up typed while opening");
		expect(store.get(goalStateBySessionAtom)["runtime-new"]?.status).toBe("complete");
	});

	it("普通会话不能在流式中排队启动目标，空闲后只提交一次，收到本会话事件即可暂停", async () => {
		store.set(activeSessionStreamingAtom, true);
		const reply = deferred<void>();
		send.mockReturnValue(reply.promise);
		const { result } = renderHook(useComposer);
		act(() => result.current.model.onToggleCompose());
		await act(async () => expect(await result.current.model.submitDraft()).toBe(false));
		expect(send).not.toHaveBeenCalled();
		store.set(activeSessionStreamingAtom, false);
		let submission: Promise<boolean> | undefined;
		act(() => {
			submission = result.current.model.submitDraft(undefined, { interactionId: "test" });
			void result.current.model.submitDraft();
			result.current.events("other", goalEvent("other", goal("active")));
		});
		expect(result.current.model.busy).toBe(true);
		expect(send.mock.calls).toEqual([[undefined, { startGoal: true, interactionId: "test" }]]);
		act(() => result.current.events("runtime-1", goalEvent("runtime-1", goal("active"))));
		expect(result.current.model.busy).toBe(false);
		expect(result.current.model.composing).toBe(false);
		vi.mocked(window.tengen.session.pauseGoal).mockResolvedValue(goal("paused"));
		await act(async () => {
			await result.current.model.pause();
			reply.resolve();
			await submission;
		});
		expect(result.current.model.state?.status).toBe("paused");
	});

	it("没有新事件时仍应用管理操作的回执", async () => {
		store.set(goalStateBySessionAtom, { "runtime-1": goal("active") });
		vi.mocked(window.tengen.session.pauseGoal).mockResolvedValue(goal("paused"));
		vi.mocked(window.tengen.session.resumeGoal).mockResolvedValue(goal("active"));
		vi.mocked(window.tengen.session.clearGoal).mockResolvedValue(null);
		const { result } = renderHook(() => useGoalModeModel(send));
		await act(async () => expect(await result.current.pause()).toBe(true));
		expect(result.current.state?.status).toBe("paused");
		await act(async () => expect(await result.current.resume()).toBe(true));
		expect(result.current.state?.status).toBe("active");
		await act(async () => expect(await result.current.clear()).toBe(true));
		expect(result.current.state).toBeNull();
		expect(result.current.canCompose).toBe(true);
	});

	it("提交失败保留草稿和目标意图", async () => {
		send.mockRejectedValue(new Error("unavailable"));
		const { result } = renderHook(() => useGoalModeModel(send));
		act(() => result.current.onToggleCompose());
		await act(async () => expect(await result.current.submitDraft()).toBe(false));
		expect(store.get(inputValueAtom)).toBe("Ship goal mode");
		expect(result.current.composing).toBe(true);
		expect(showToast).toHaveBeenCalledWith({ variant: "error", message: "goalMode.operationFailed" });
	});
});

function goal(status: CodingAgentGoalState["status"]): CodingAgentGoalState {
	return {
		goalId: "goal-1",
		objective: "Ship goal mode",
		status,
		tokensUsed: 1_000,
		timeUsedSeconds: 2,
		continuationCount: 1,
		createdAt: "t",
		updatedAt: "t",
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((accept) => { resolve = accept; });
	return { promise, resolve };
}

function goalEvent(runtimeId: string, payload: CodingAgentGoalState | null) {
	return {
		schemaVersion: 1 as const,
		channel: "runtime" as const,
		type: "session.extension" as const,
		sessionId: runtimeId,
		eventId: "goal-event",
		timestamp: 1,
		source: "runtime-core" as const,
		extensionId: "coding-agent.goal",
		event: "changed",
		payload,
	};
}
