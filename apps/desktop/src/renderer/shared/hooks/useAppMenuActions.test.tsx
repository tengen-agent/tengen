// @vitest-environment jsdom
import type { AppMenuAction } from "@preload/api";
import {
	aboutDialogOpenAtom,
	settingsModalAtom,
	updaterRestartDialogOpenAtom,
	updaterStateAtom,
} from "@shared/store/atoms";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppMenuActions } from "./useAppMenuActions";

let registeredHandler: ((action: AppMenuAction) => void) | null = null;
let unsubscribeCount = 0;
let checkCount = 0;

vi.stubGlobal(
	"window",
	Object.assign(globalThis.window, {
		tengen: {
			appLifecycle: {
				onMenuAction: (handler: (action: AppMenuAction) => void) => {
					registeredHandler = handler;
					return () => {
						unsubscribeCount += 1;
						if (registeredHandler === handler) registeredHandler = null;
					};
				},
			},
			updater: {
				check: async () => {
					checkCount += 1;
					return { phase: "checking" as const, currentVersion: "0.6.55" };
				},
			},
			shell: {
				openExternal: async () => {},
			},
		},
	}),
);

describe("useAppMenuActions", () => {
	beforeEach(() => {
		registeredHandler = null;
		unsubscribeCount = 0;
		checkCount = 0;
	});

	it("收到 macOS 系统菜单动作时直接拉起关于或检查更新浮窗，不进入设置页，并在卸载时取消订阅", () => {
		const store = createStore();
		store.set(updaterStateAtom, { phase: "idle", currentVersion: "0.6.55" });
		const wrapper = ({ children }: { children: ReactNode }) => createElement(Provider, { store }, children);

		const { unmount } = renderHook(() => useAppMenuActions(), { wrapper });
		expect(registeredHandler).not.toBeNull();

		act(() => registeredHandler?.("about"));
		expect(store.get(aboutDialogOpenAtom)).toBe(true);
		expect(store.get(settingsModalAtom).open).toBe(false);

		act(() => registeredHandler?.("check-updates"));
		expect(store.get(updaterRestartDialogOpenAtom)).toBe(true);
		expect(store.get(settingsModalAtom).open).toBe(false);
		expect(checkCount).toBe(1);

		unmount();
		expect(unsubscribeCount).toBe(1);
		expect(registeredHandler).toBeNull();
	});
});
