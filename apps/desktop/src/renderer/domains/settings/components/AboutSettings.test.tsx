// @vitest-environment jsdom
import commonZh from "@/shared/i18n/locales/zh/common.json";
import settingsZh from "@/shared/i18n/locales/zh/settings.json";
import { DiagnosticsExportDialog } from "@shared/components/DiagnosticsExportDialog";
import { UpdateRestartDialog } from "@shared/components/UpdateRestartDialog";
import { ConfirmDialog } from "@shared/components/ui/confirm-dialog";
import { debugModeAtom, updaterStateAtom } from "@shared/store/atoms";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AboutSettings } from "./AboutSettings";

async function renderAboutSettings(initialDebugMode = false) {
	const i18n = createInstance();
	await i18n.init({ lng: "zh", resources: { zh: { common: commonZh, settings: settingsZh } } });
	const store = createStore();
	store.set(debugModeAtom, initialDebugMode);
	store.set(updaterStateAtom, { phase: "idle", currentVersion: "0.6.50" });

	const savedPatches: Array<Record<string, unknown>> = [];
	const debugActions: string[] = [];
	const updateChecks: number[] = [];

	vi.stubGlobal("tengen", {
		config: {
			set: async (patch: Record<string, unknown>) => {
				savedPatches.push(patch);
			},
		},
		debug: {
			clearDebugDir: async () => {
				debugActions.push("clearDebugDir");
			},
		},
		updater: {
			check: async () => {
				updateChecks.push(updateChecks.length + 1);
				return { phase: "idle", currentVersion: "0.6.50" };
			},
			getCurrentReleaseNote: async () => null,
		},
		appMonitor: {
			recordEvent: () => undefined,
		},
	});

	render(
		<Provider store={store}>
			<I18nextProvider i18n={i18n}>
				<div className="isolate">
					<AboutSettings />
					<UpdateRestartDialog />
					<DiagnosticsExportDialog />
					<ConfirmDialog />
				</div>
			</I18nextProvider>
		</Provider>,
	);

	return {
		store,
		savedPatches,
		debugActions,
		updateChecks,
		user: userEvent.setup(),
	};
}

describe("AboutSettings 关于设置页用户流程", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		localStorage.clear();
	});

	it("在关于页点击检查更新会触发检查并在 document.body 打开版本检查弹窗", async () => {
		const { updateChecks, user } = await renderAboutSettings();

		expect(screen.getByRole("heading", { name: settingsZh.tabAbout })).toBeTruthy();
		expect(screen.getByText(settingsZh.appVersion)).toBeTruthy();

		await user.click(screen.getByRole("button", { name: settingsZh.updaterCheck }));

		const dialog = await screen.findByRole("dialog", { name: commonZh.updateDialog.latestTitle });
		expect(document.body.contains(dialog)).toBe(true);
		expect(updateChecks).toEqual([1]);
	});

	it("开启调试模式直接持久化，关闭时弹出确认框并在确认后清空调试数据", async () => {
		const { savedPatches, debugActions, user } = await renderAboutSettings(false);

		const debugSwitch = screen.getByRole("switch", { name: settingsZh.debugMode });
		expect(debugSwitch.getAttribute("aria-checked")).toBe("false");

		await user.click(debugSwitch);
		await waitFor(() => {
			expect(debugSwitch.getAttribute("aria-checked")).toBe("true");
		});
		expect(savedPatches).toContainEqual({ debugMode: true });
		expect(localStorage.getItem("tengen-debug-mode")).toBe("true");

		await user.click(debugSwitch);
		expect(await screen.findByText(settingsZh.closeDebugTitle)).toBeTruthy();
		expect(debugSwitch.getAttribute("aria-checked")).toBe("true");

		await user.click(screen.getByRole("button", { name: settingsZh.closeDebugConfirm }));
		await waitFor(() => {
			expect(debugSwitch.getAttribute("aria-checked")).toBe("false");
		});
		expect(debugActions).toEqual(["clearDebugDir"]);
		expect(savedPatches).toContainEqual({ debugMode: false });
		expect(localStorage.getItem("tengen-debug-mode")).toBe("false");
	});

	it("点击导出诊断包会打开挂在 document.body 上的诊断导出弹窗", async () => {
		const { user } = await renderAboutSettings();

		await user.click(screen.getByRole("button", { name: settingsZh.export }));

		const dialog = await screen.findByRole("dialog", { name: commonZh.diagnosticsExport.title });
		expect(document.body.contains(dialog)).toBe(true);
	});
});
