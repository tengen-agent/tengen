import { app, ipcMain } from "electron";
import { readCurrentReleaseNote } from "../current-release-note.js";
import { getAppLanguage } from "../i18n/index.js";
import { getAppVersion, updaterService } from "../updater.js";

export function registerUpdaterIpc(): () => void {
	ipcMain.handle("tengen:updater:check", async () => {
		return updaterService.check();
	});

	ipcMain.handle("tengen:updater:sync", async () => {
		await updaterService.syncInBackground();
	});

	ipcMain.handle("tengen:updater:get-state", () => {
		return updaterService.getState();
	});

	ipcMain.handle("tengen:updater:get-current-version", () => {
		return getAppVersion();
	});

	ipcMain.handle("tengen:updater:get-current-release-note", () => {
		return (
			readCurrentReleaseNote({
				version: getAppVersion(),
				isPackaged: app.isPackaged,
				resourcesPath: process.resourcesPath,
				cwd: process.cwd(),
				language: getAppLanguage(),
			}) ?? null
		);
	});

	ipcMain.handle("tengen:updater:download", async () => {
		return updaterService.startDownload();
	});

	ipcMain.handle("tengen:updater:install", async () => {
		await updaterService.install();
	});

	ipcMain.handle("tengen:updater:dismiss", () => {
		updaterService.dismissReady();
	});

	ipcMain.handle("tengen:updater:cancel", () => {
		updaterService.cancel();
	});

	return () => {
		ipcMain.removeHandler("tengen:updater:check");
		ipcMain.removeHandler("tengen:updater:sync");
		ipcMain.removeHandler("tengen:updater:get-state");
		ipcMain.removeHandler("tengen:updater:get-current-version");
		ipcMain.removeHandler("tengen:updater:get-current-release-note");
		ipcMain.removeHandler("tengen:updater:download");
		ipcMain.removeHandler("tengen:updater:install");
		ipcMain.removeHandler("tengen:updater:dismiss");
		ipcMain.removeHandler("tengen:updater:cancel");
	};
}
