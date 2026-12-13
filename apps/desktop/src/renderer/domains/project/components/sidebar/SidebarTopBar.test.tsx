// @vitest-environment jsdom
import commonZh from "@/shared/i18n/locales/zh/common.json";
import projectZh from "@/shared/i18n/locales/zh/project.json";
import { AboutDialog } from "@shared/components/AboutDialog";
import {
	ABOUT_LICENSE_URL,
	ABOUT_REPOSITORY_DISPLAY,
	ABOUT_REPOSITORY_URL,
} from "@shared/components/useAboutDialogModel";
import {
	aboutDialogOpenAtom,
	settingsModalAtom,
	updaterCurrentNotesDialogOpenAtom,
	updaterRestartDialogOpenAtom,
	updaterStateAtom,
} from "@shared/store/atoms";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarTopBar } from "./SidebarTopBar";

vi.mock("./SidebarCommandMenuTrigger", () => ({
	SidebarCommandMenuTrigger: () => null,
}));

vi.mock("./update/SidebarUpdateButton", () => ({
	SidebarUpdateButton: () => null,
}));

const checkCalls: number[] = [];
const openedUrls: string[] = [];

vi.stubGlobal(
	"window",
	Object.assign(globalThis.window, {
		tengen: {
			updater: {
				check: async () => {
					checkCalls.push(1);
					return { phase: "checking" as const, currentVersion: "0.6.55" };
				},
			},
			shell: {
				openExternal: async (url: string) => {
					openedUrls.push(url);
				},
			},
		},
	}),
);

async function renderSidebarWithAbout(initialUpdaterState?: {
	phase: "idle" | "checking" | "available" | "downloading" | "ready" | "installing" | "error";
	currentVersion: string;
	manualUpdate?: boolean;
	externallyManaged?: boolean;
	releasePageUrl?: string;
}) {
	const i18n = createInstance();
	await i18n.init({
		lng: "zh",
		resources: {
			zh: {
				common: commonZh,
				project: projectZh,
			},
		},
	});
	const store = createStore();
	store.set(
		updaterStateAtom,
		initialUpdaterState ?? {
			phase: "idle",
			currentVersion: "0.6.55",
		},
	);

	const result = render(
		<Provider store={store}>
			<I18nextProvider i18n={i18n}>
				<div className="isolate">
					<SidebarTopBar floating={false} />
					<AboutDialog />
				</div>
			</I18nextProvider>
		</Provider>,
	);

	return { store, ...result };
}

beforeEach(() => {
	checkCalls.length = 0;
	openedUrls.length = 0;
});

afterEach(() => {
	cleanup();
});

describe("SidebarTopBar 品牌菜单与关于项目弹窗", () => {
	it("点击左上角品牌名展开菜单，点击「检查更新」直接弹出更新浮窗且不进入设置", async () => {
		const user = userEvent.setup();
		const { store } = await renderSidebarWithAbout();

		const trigger = screen.getByRole("button", { name: /Tengen/i });
		expect(trigger.className).toContain("no-drag");
		await user.click(trigger);

		const aboutItem = await screen.findByRole("menuitem", { name: projectZh.sidebar.brandMenu.about });
		const checkItem = screen.getByRole("menuitem", { name: projectZh.sidebar.brandMenu.checkUpdates });
		expect(aboutItem).toBeTruthy();
		expect(checkItem).toBeTruthy();

		await user.click(checkItem);

		expect(store.get(updaterRestartDialogOpenAtom)).toBe(true);
		expect(store.get(settingsModalAtom).open).toBe(false);
		expect(checkCalls).toHaveLength(1);
	});

	it("更新已处于下载中或就绪时，点击「检查更新」仅打开浮窗而不重复发起检查", async () => {
		const user = userEvent.setup();
		const { store } = await renderSidebarWithAbout({
			phase: "downloading",
			currentVersion: "0.6.55",
		});

		await user.click(screen.getByRole("button", { name: /Tengen/i }));
		await user.click(await screen.findByRole("menuitem", { name: projectZh.sidebar.brandMenu.checkUpdates }));

		expect(store.get(updaterRestartDialogOpenAtom)).toBe(true);
		expect(checkCalls).toHaveLength(0);
	});

	it("手动更新构建点击「检查更新」时打开外部发布页，不触发应用内检查", async () => {
		const user = userEvent.setup();
		const { store } = await renderSidebarWithAbout({
			phase: "idle",
			currentVersion: "0.6.55",
			manualUpdate: true,
			releasePageUrl: "https://github.com/deqiying/tengen/releases",
		});

		await user.click(screen.getByRole("button", { name: /Tengen/i }));
		await user.click(await screen.findByRole("menuitem", { name: projectZh.sidebar.brandMenu.checkUpdates }));

		expect(openedUrls).toEqual(["https://github.com/deqiying/tengen/releases"]);
		expect(store.get(updaterRestartDialogOpenAtom)).toBe(false);
		expect(checkCalls).toHaveLength(0);
	});

	it("点击「关于」弹出独立关于弹窗（不进入设置），展示当前仓库与协议并支持复制、跳转与 Esc 关闭", async () => {
		const user = userEvent.setup();
		const { store, container } = await renderSidebarWithAbout();

		await user.click(screen.getByRole("button", { name: /Tengen/i }));
		await user.click(await screen.findByRole("menuitem", { name: projectZh.sidebar.brandMenu.about }));

		expect(store.get(aboutDialogOpenAtom)).toBe(true);
		expect(store.get(settingsModalAtom).open).toBe(false);

		const dialog = await screen.findByRole("dialog", { name: commonZh.aboutDialog.title });
		// Portal 到 document.body，不受 isolate 容器层叠上下文限制。
		expect(container.contains(dialog)).toBe(false);
		expect(document.body.contains(dialog)).toBe(true);

		const about = within(dialog);
		expect(about.getByText("Tengen")).toBeTruthy();
		expect(about.getByText("v0.6.55")).toBeTruthy();
		expect(about.getByText(ABOUT_REPOSITORY_DISPLAY)).toBeTruthy();
		expect(about.getByText("Apache-2.0")).toBeTruthy();
		// 不展示官网与文档。
		expect(about.queryByText(/tengen\.dev/i)).toBeNull();

		await user.click(screen.getByRole("button", { name: commonZh.aboutDialog.copyVersion }));
		await waitFor(async () => {
			expect(await navigator.clipboard.readText()).toBe("v0.6.55");
		});
		expect(screen.getByRole("button", { name: commonZh.aboutDialog.copied })).toBeTruthy();

		await user.click(screen.getByRole("button", { name: ABOUT_REPOSITORY_DISPLAY }));
		await user.click(screen.getByRole("button", { name: /Apache-2\.0/ }));
		expect(openedUrls).toEqual([ABOUT_REPOSITORY_URL, ABOUT_LICENSE_URL]);

		await user.click(screen.getByRole("button", { name: commonZh.aboutDialog.copyRepository }));
		await waitFor(async () => {
			expect(await navigator.clipboard.readText()).toBe(ABOUT_REPOSITORY_URL);
		});

		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(store.get(aboutDialogOpenAtom)).toBe(false));
	});

	it("关于弹窗内可直达「版本介绍」或「检查更新」并自动关闭关于弹窗", async () => {
		const user = userEvent.setup();
		const { store } = await renderSidebarWithAbout();

		await user.click(screen.getByRole("button", { name: /Tengen/i }));
		await user.click(await screen.findByRole("menuitem", { name: projectZh.sidebar.brandMenu.about }));
		await user.click(await screen.findByRole("button", { name: commonZh.aboutDialog.viewReleaseNotes }));

		expect(store.get(aboutDialogOpenAtom)).toBe(false);
		expect(store.get(updaterCurrentNotesDialogOpenAtom)).toBe(true);

		// 再次打开关于弹窗，点击底部的「检查更新」。
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await user.click(screen.getByRole("button", { name: "Tengen" }));
		await user.click(await screen.findByRole("menuitem", { name: projectZh.sidebar.brandMenu.about }));
		await user.click(await screen.findByRole("button", { name: commonZh.aboutDialog.checkUpdates }));

		expect(store.get(aboutDialogOpenAtom)).toBe(false);
		expect(store.get(updaterCurrentNotesDialogOpenAtom)).toBe(false);
		expect(store.get(updaterRestartDialogOpenAtom)).toBe(true);
		expect(checkCalls).toHaveLength(1);
	});
});
