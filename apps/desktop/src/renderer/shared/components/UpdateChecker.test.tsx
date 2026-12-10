/**
 * @vitest-environment jsdom
 */
import common from "@/shared/i18n/locales/en/common.json";
import settings from "@/shared/i18n/locales/en/settings.json";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@/shared/notification-preferences";
import { AboutSettings } from "@domains/settings/components/AboutSettings";
import type { UpdaterState } from "@preload/api";
import { useUpdaterInit } from "@shared/hooks/useUpdaterInit";
import { updaterCurrentNotesDialogOpenAtom, updaterStateAtom } from "@shared/store/updater-atoms";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateCheckerAction } from "./UpdateChecker";
import { UpdateRestartDialog } from "./UpdateRestartDialog";

function SettingsWithUpdateDialog() {
	useUpdaterInit();
	return (
		<>
			<AboutSettings />
			<UpdateRestartDialog />
		</>
	);
}

async function openSettings(initialState: UpdaterState | Promise<UpdaterState>, checkedState?: UpdaterState) {
	const i18n = createInstance();
	await i18n.init({ lng: "en", resources: { en: { common, settings } } });
	const store = createStore();
	let listener: ((state: UpdaterState) => void) | undefined;
	const openedPages: string[] = [];
	const check = vi.fn(async () => {
		const result = checkedState ?? (await initialState);
		listener?.(result);
		return result;
	});
	vi.stubGlobal("tengen", {
		config: { get: async () => ({ notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES }) },
		models: { get: async () => ({ providers: {} }) },
		updater: {
			getState: async () => initialState,
			onStateChanged: (handler: (state: UpdaterState) => void) => {
				listener = handler;
				return () => {
					listener = undefined;
				};
			},
			check,
		},
		shell: {
			openExternal: async (url: string) => {
				openedPages.push(url);
			},
		},
	});
	render(
		<Provider store={store}>
			<I18nextProvider i18n={i18n}>
				<SettingsWithUpdateDialog />
			</I18nextProvider>
		</Provider>,
	);
	return { check, openedPages, user: userEvent.setup() };
}

const releasePageUrl = "https://github.com/example/my-tengen/releases";

const labels = {
	check: "检查更新",
	checking: "正在检查更新",
	checkingBtn: "检查中...",
	currentVersion: (v: string) => v,
	download: "下载",
	downloading: (p: number) => `下载中 ${p}%`,
	idle: (v: string) => v,
	newVersion: (v: string) => v,
	restart: "重启",
};

describe("UpdateCheckerAction", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("下载中按钮禁用并显示百分比，不能再次检查", () => {
		const onCheck = vi.fn();
		render(<UpdateCheckerAction checking={false} labels={labels} onCheck={onCheck} phase="downloading" progress={0.42} />);
		const button = screen.getByTestId("updater-check") as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(button.textContent).toContain("下载中 42%");
	});

	it("shows the install channel in settings and keeps the current release notes accessible", async () => {
		const i18n = createInstance();
		await i18n.init({ lng: "en", resources: { en: { settings } } });
		const store = createStore();
		store.set(updaterStateAtom, { currentVersion: "1.0.0", phase: "idle", externallyManaged: true, releasePageUrl });
		vi.stubGlobal("tengen", {
			config: { get: async () => ({ notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES }) },
			models: { get: async () => ({ providers: {} }) },
		});
		render(
			<Provider store={store}>
				<I18nextProvider i18n={i18n}>
					<AboutSettings />
				</I18nextProvider>
			</Provider>,
		);
		expect(screen.getByRole("button", { name: /same channel you installed it from/ }).getAttribute("aria-label")).toContain(
			"1.0.0",
		);
		expect(screen.queryByRole("button", { name: settings.updaterCheck })).toBeNull();
		expect(screen.queryByRole("button", { name: settings.updaterViewReleases })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: settings.updaterViewCurrent }));
		expect(store.get(updaterCurrentNotesDialogOpenAtom)).toBe(true);
	});

	it("opens the build repository's releases in a browser without checking a manual install", async () => {
		let resolveInitialState: ((state: UpdaterState) => void) | undefined;
		const pendingState = new Promise<UpdaterState>((resolve) => {
			resolveInitialState = resolve;
		});
		const { check, openedPages, user } = await openSettings(pendingState);
		expect(screen.queryByRole("button", { name: settings.updaterCheck })).toBeNull();
		resolveInitialState?.({ currentVersion: "1.0.0", phase: "idle", manualUpdate: true, releasePageUrl });
		const releases = await screen.findByRole("button", { name: settings.updaterViewReleases });
		expect(screen.getByRole("button", { name: /manually/ }).getAttribute("aria-label")).toContain("1.0.0");
		expect(screen.queryByRole("button", { name: settings.updaterCheck })).toBeNull();

		await user.click(releases);

		expect(openedPages).toEqual([releasePageUrl]);
		expect(check.mock.calls).toEqual([]);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("checks in app, then opens the same repository from the update dialog's full release history", async () => {
		const initialState = { currentVersion: "1.0.0", phase: "idle", releasePageUrl } as const;
		const { check, openedPages, user } = await openSettings(initialState, {
			...initialState,
			phase: "available",
			latestVersion: "1.2.0",
			releaseNote: "- Latest notes",
			earlierReleaseNotes: [{ version: "1.1.0", note: "- Earlier notes" }],
		});
		const checkButton = await screen.findByRole("button", { name: settings.updaterCheck });
		expect(screen.queryByRole("button", { name: settings.updaterViewReleases })).toBeNull();

		await user.click(checkButton);
		const viewAll = await screen.findByRole("button", { name: common.updateDialog.viewAll });
		expect(screen.getByRole("dialog").textContent).toContain("Latest notes");
		expect(check.mock.calls).toEqual([[]]);
		expect(openedPages).toEqual([]);

		await user.click(viewAll);
		expect(openedPages).toEqual([releasePageUrl]);
	});

	it("shows the failure reason and lets the user open GitHub releases or retry when update check fails", async () => {
		const initialState = { currentVersion: "0.6.47", phase: "idle", releasePageUrl } as const;
		const errorText = "The update manifest for the latest release isn't ready yet.";
		const { check, openedPages, user } = await openSettings(initialState, {
			...initialState,
			phase: "error",
			error: errorText,
		});
		const checkButton = await screen.findByRole("button", { name: settings.updaterCheck });

		await user.click(checkButton);
		const openReleasesButton = await screen.findByRole("button", { name: common.updateDialog.openReleases });
		expect(screen.getByRole("dialog").textContent).toContain(errorText);

		await user.click(openReleasesButton);
		expect(openedPages).toEqual([releasePageUrl]);

		const retryButton = screen.getByRole("button", { name: common.updateDialog.retry });
		await user.click(retryButton);
		expect(check.mock.calls).toEqual([[], []]);
	});

	it("空闲时可点击检查", () => {
		render(<UpdateCheckerAction checking={false} labels={labels} onCheck={() => {}} phase="idle" />);
		const button = screen.getByTestId("updater-check") as HTMLButtonElement;
		expect(button.disabled).toBe(false);
		expect(button.textContent).toContain("检查更新");
	});
});
