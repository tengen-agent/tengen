import { SETUP_WIZARD_STORAGE_KEY } from "../src/renderer/shared/setup-wizard/storage";
import en from "../src/shared/i18n/locales/en/common.json" with { type: "json" };
import zh from "../src/shared/i18n/locales/zh/common.json" with { type: "json" };

const packaged = process.env.TENGEN_E2E_PACKAGED === "1";
const UPDATE_TIMEOUT_MS = 60_000;

async function focusMainRenderer(): Promise<void> {
	await browser.waitUntil(
		async () => {
			for (const handle of await browser.getWindowHandles()) {
				await browser.switchToWindow(handle);
				if ((await browser.getUrl()).includes("index.html")) return true;
			}
			return false;
		},
		{
			timeout: UPDATE_TIMEOUT_MS,
			timeoutMsg: "Main renderer window was not available before updater E2E",
		},
	);
}

async function waitForUpdaterPhase(
	element: WebdriverIO.Element,
	phase: "idle" | "checking" | "available" | "downloading" | "ready" | "installing" | "error",
): Promise<void> {
	await browser.waitUntil(async () => (await element.getAttribute("data-updater-phase")) === phase, {
		timeout: UPDATE_TIMEOUT_MS,
		timeoutMsg: `Updater UI did not reach the ${phase} phase`,
	});
}

describe("Tengen Desktop packaged updater", () => {
	(packaged ? it : it.skip)("checks the configured update feed through the settings UI", async () => {
		await focusMainRenderer();
		const currentVersion = await browser.electron.execute((electron) => electron.app.getVersion());

		// Exercise an existing installation with first-run setup already completed.
		await browser.execute((setupKey) => {
			localStorage.setItem(setupKey, "1");
		}, SETUP_WIZARD_STORAGE_KEY);
		await browser.refresh();
		const appFrame = await $(".app-frame").getElement();
		await appFrame.waitForDisplayed({ timeout: UPDATE_TIMEOUT_MS });

		// `/settings/$tab` is a route compatibility bridge that opens the in-memory
		// SettingsModal and immediately redirects back to the underlying route, so it
		// must run after reload once the router and root layout are mounted.
		// The update check lives on the dedicated About tab.
		await browser.execute(() => {
			window.location.hash = "/settings/about";
		});
		const checkButton = await $('[data-testid="updater-check"]').getElement();
		await checkButton.waitForDisplayed({ timeout: UPDATE_TIMEOUT_MS });

		// The startup check can still own the button when settings first opens.
		await checkButton.waitForEnabled({ timeout: UPDATE_TIMEOUT_MS });
		await checkButton.scrollIntoView({ block: "center" });
		await checkButton.click();
		await waitForUpdaterPhase(checkButton, "checking");

		if (process.platform === "linux") {
			await waitForUpdaterPhase(checkButton, "available");
			// SettingsModal is also a role="dialog" aria-modal="true" surface; exclude it
			// so this selector waits specifically for UpdateRestartDialog.
			const dialog = await $('[role="dialog"][aria-modal="true"]:not([data-slot="settings-modal-content"])');
			await dialog.waitForDisplayed({ timeout: UPDATE_TIMEOUT_MS });
			expect(await dialog.getText()).toContain(currentVersion);

			const language = await $("html").getAttribute("lang");
			const labels = language?.startsWith("zh") ? zh : en;
			await dialog.$(`button=${labels.updateDialog.updateNow}`).click();
			await waitForUpdaterPhase(checkButton, "ready");
		} else {
			await waitForUpdaterPhase(checkButton, "idle");
			expect(await $("body").getText()).toContain(currentVersion);
		}
	});
});
