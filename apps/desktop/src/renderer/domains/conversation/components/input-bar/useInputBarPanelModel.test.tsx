// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useOpenActivityTab", () => ({
	useOpenActivityTab: () => vi.fn(),
}));

import { useInputBarPanelModel } from "./useInputBarPanelModel";

describe("useInputBarPanelModel queue default expansion", () => {
	it("排队列表非空时默认展开，手动收起后保持折叠，清空再入队或切换会话后重新默认展开", () => {
		const sessionA = { cwd: "/work", runtimeId: "rt-a" };
		const sessionB = { cwd: "/work", runtimeId: "rt-b" };

		const { result, rerender } = renderHook(
			({ session, hasQueueItems }: { session: { cwd: string; runtimeId: string } | null; hasQueueItems: boolean }) =>
				useInputBarPanelModel(session, undefined, { hasQueueItems }),
			{
				initialProps: {
					session: sessionA as { cwd: string; runtimeId: string } | null,
					hasQueueItems: false,
				},
			},
		);

		expect(result.current.drawerActiveTab).toBeNull();

		// 队列 0 -> 非空：自动展开
		rerender({ session: sessionA, hasQueueItems: true });
		expect(result.current.drawerActiveTab).toBe("queue");

		// 用户手动折叠：保持折叠，不再强行弹开
		act(() => {
			result.current.setDrawerActiveTab(null);
		});
		expect(result.current.drawerActiveTab).toBeNull();

		rerender({ session: sessionA, hasQueueItems: true });
		expect(result.current.drawerActiveTab).toBeNull();

		// 队列清空后再次入队：重新默认展开
		rerender({ session: sessionA, hasQueueItems: false });
		expect(result.current.drawerActiveTab).toBeNull();
		rerender({ session: sessionA, hasQueueItems: true });
		expect(result.current.drawerActiveTab).toBe("queue");

		// 用户折叠后切换到另一个有排队的会话：新会话默认展开
		act(() => {
			result.current.setDrawerActiveTab(null);
		});
		expect(result.current.drawerActiveTab).toBeNull();

		rerender({ session: sessionB, hasQueueItems: true });
		expect(result.current.drawerActiveTab).toBe("queue");

		// 无激活会话时关闭抽屉
		rerender({ session: null, hasQueueItems: false });
		expect(result.current.drawerActiveTab).toBeNull();
	});

	it("挂载时已存在排队消息则首帧直接展开，且不抢占其他已激活 tab", () => {
		const sessionA = { cwd: "/work", runtimeId: "rt-a" };
		const { result, rerender } = renderHook(
			({ hasQueueItems }: { hasQueueItems: boolean }) =>
				useInputBarPanelModel(sessionA, undefined, { hasQueueItems }),
			{ initialProps: { hasQueueItems: true } },
		);

		expect(result.current.drawerActiveTab).toBe("queue");

		// 切换到权限请求 tab 后队列继续存在，不抢占回 queue
		act(() => {
			result.current.setDrawerActiveTab("sandbox-permission");
		});
		rerender({ hasQueueItems: true });
		expect(result.current.drawerActiveTab).toBe("sandbox-permission");
	});
});
