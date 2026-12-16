// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useNewSessionActivityPanel } from "@domains/conversation/components/new-session/useNewSessionActivityPanel";
import { ACTIVITY_PANEL_OPEN_STORAGE_KEY, activityPanelOpenAtom } from "./activity-atoms";

/**
 * 模拟重启：展开态在模块加载时就从 localStorage 读回，所以重新导入一份模块、
 * 用全新的 store 读取，才等价于「重开 Tengen 后的第一帧」。
 */
async function restart(): Promise<boolean> {
	vi.resetModules();
	const atoms = await import("./activity-atoms");
	return createStore().get(atoms.activityPanelOpenAtom);
}

function renderNewSessionPanel(cwd: string | null) {
	const store = createStore();
	const wrapper = ({ children }: { children: ReactNode }) => createElement(Provider, { store }, children);
	return renderHook(({ scope }: { scope: string | null }) => useNewSessionActivityPanel(scope), {
		initialProps: { scope: cwd },
		wrapper,
	});
}

beforeEach(() => {
	localStorage.clear();
});

describe("活动面板展开态持久化", () => {
	it("没有记录时默认收起（升级后首次启动行为不变）", async () => {
		expect(await restart()).toBe(false);
	});

	it("用户在项目里展开面板后重启，面板仍是展开的；再收起后重启则保持收起", async () => {
		const { result, unmount } = renderNewSessionPanel("/w/demo");
		expect(result.current.open).toBe(false);

		act(() => result.current.toggle());
		expect(result.current.open).toBe(true);
		expect(localStorage.getItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY)).toBe("true");
		unmount();

		expect(await restart()).toBe(true);

		const reopened = renderNewSessionPanel("/w/demo");
		act(() => reopened.result.current.toggle());
		expect(reopened.result.current.open).toBe(false);
		reopened.unmount();

		expect(await restart()).toBe(false);
	});

	it("进入「对话」scope 的自动收起同样记为最后状态", async () => {
		const { result, rerender } = renderNewSessionPanel("/w/demo");
		act(() => result.current.toggle());
		expect(await restart()).toBe(true);

		rerender({ scope: null });

		expect(result.current.open).toBe(false);
		expect(await restart()).toBe(false);
	});

	it("程序打开面板（插件、Turn Review 等直接写 atom）也会记住", async () => {
		const store = createStore();
		store.set(activityPanelOpenAtom, true);

		expect(await restart()).toBe(true);
	});

	it.each([
		["非布尔 JSON", JSON.stringify("yes")],
		["损坏的 JSON", "{"],
	])("记录是%s时回落为收起", async (_label, raw) => {
		localStorage.setItem(ACTIVITY_PANEL_OPEN_STORAGE_KEY, raw);

		expect(await restart()).toBe(false);
	});
});
