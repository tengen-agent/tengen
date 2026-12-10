// @vitest-environment jsdom
import {
	activeSessionAtom,
	defaultConversationCwdAtom,
	sessionsMapAtom,
} from "@shared/store/atoms";
import { act, renderHook, waitFor } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@shared/i18n", () => ({
	i18n: { t: (key: string) => key },
}));

vi.mock("./flyToSidebarSession", () => ({
	flyToSidebarSession: vi.fn(async () => undefined),
	readAiAssistOriginRect: vi.fn(() => null),
}));

const { useSettingsAiAssist } = await import("./useSettingsAiAssist");

describe("useSettingsAiAssist", () => {
	const store = getDefaultStore();
	const createdRequests: Array<{ config: unknown; kind: unknown }> = [];
	const sentPrompts: Array<{ sessionId: string; request: { text: string; metadata?: Record<string, unknown> } }> = [];

	beforeEach(() => {
		createdRequests.length = 0;
		sentPrompts.length = 0;
		store.set(defaultConversationCwdAtom, "/conv");
		store.set(sessionsMapAtom, new Map());
		store.set(activeSessionAtom, {
			cwd: "/project/current",
			runtimeId: "foreground-runtime",
			sessionPath: "/project/current/.tengen/sessions/active.jsonl",
		});
		vi.stubGlobal("tengen", {
			session: {
				create: async (config: unknown, kind: unknown) => {
					createdRequests.push({ config, kind });
					return {
						sessionId: "assist-runtime-1",
						sessionPath: "/conv/.tengen/sessions/assist-1.jsonl",
						cwd: "/conv/session-1",
					};
				},
				prompt: async (sessionId: string, request: { text: string; metadata?: Record<string, unknown> }) => {
					sentPrompts.push({ sessionId, request });
				},
			},
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		store.set(activeSessionAtom, null);
		store.set(sessionsMapAtom, new Map());
	});

	it("后台创建独立会话并发送 prompt，不顶替底层前台 activeSessionAtom", async () => {
		const { result } = renderHook(() => useSettingsAiAssist("models"));
		expect(result.current).not.toBeNull();

		act(() => {
			result.current?.setIntent("帮我打开调试模式");
		});

		await act(async () => {
			await result.current?.submit();
		});

		await waitFor(() => {
			expect(createdRequests).toEqual([{ config: { cwd: "/conv" }, kind: "conversation" }]);
			expect(sentPrompts).toHaveLength(1);
			expect(sentPrompts[0]?.sessionId).toBe("assist-runtime-1");
			expect(sentPrompts[0]?.request.text).toContain("帮我打开调试模式");
			expect(sentPrompts[0]?.request.metadata?.settingsAssistTabId).toBe("models");
		});

		// 前台会话原封不动，不被后台 AI 辅助会话切走
		expect(store.get(activeSessionAtom)).toEqual({
			cwd: "/project/current",
			runtimeId: "foreground-runtime",
			sessionPath: "/project/current/.tengen/sessions/active.jsonl",
		});

		// 侧边栏默认会话桶中已乐观插入新会话，供飞球定位与用户点击进入
		const sessions = store.get(sessionsMapAtom).get("/conv") ?? [];
		expect(sessions.some((s) => s.path === "/conv/.tengen/sessions/assist-1.jsonl")).toBe(true);
	});
});
