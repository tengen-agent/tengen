import { ipcMain } from "electron";
import { getRuntimeManager } from "../runtimes/manager.js";
import type { RuntimeType } from "../runtimes/types.js";

export const RUNTIMES_CHANNELS = {
	GET_STATUS: "tengen:runtimes:get-status",
	REINSTALL: "tengen:runtimes:reinstall",
	UNINSTALL: "tengen:runtimes:uninstall",
	CANCEL_INSTALL: "tengen:runtimes:cancel-install",
	REDETECT: "tengen:runtimes:redetect",
	INSTALL_GIT: "tengen:runtimes:install-git",
} as const;

function runtimeType(type: unknown): RuntimeType {
	if (type !== "node" && type !== "python") throw new Error("Invalid runtime type");
	return type;
}

export function registerRuntimesIpc(): () => void {
	ipcMain.handle(RUNTIMES_CHANNELS.GET_STATUS, () => {
		return getRuntimeManager().getStatus();
	});

	ipcMain.handle(RUNTIMES_CHANNELS.REINSTALL, (_event, type: unknown) =>
		getRuntimeManager().reinstall(runtimeType(type)),
	);
	ipcMain.handle(RUNTIMES_CHANNELS.UNINSTALL, (_event, type: unknown) =>
		getRuntimeManager().uninstall(runtimeType(type)),
	);
	ipcMain.handle(RUNTIMES_CHANNELS.CANCEL_INSTALL, (_event, type: unknown) =>
		getRuntimeManager().cancelInstall(runtimeType(type)),
	);

	ipcMain.handle(RUNTIMES_CHANNELS.REDETECT, () => {
		return getRuntimeManager().redetect();
	});

	ipcMain.handle(RUNTIMES_CHANNELS.INSTALL_GIT, () => {
		return getRuntimeManager().installGit();
	});

	return () => {
		ipcMain.removeHandler(RUNTIMES_CHANNELS.GET_STATUS);
		ipcMain.removeHandler(RUNTIMES_CHANNELS.REINSTALL);
		ipcMain.removeHandler(RUNTIMES_CHANNELS.UNINSTALL);
		ipcMain.removeHandler(RUNTIMES_CHANNELS.CANCEL_INSTALL);
		ipcMain.removeHandler(RUNTIMES_CHANNELS.REDETECT);
		ipcMain.removeHandler(RUNTIMES_CHANNELS.INSTALL_GIT);
	};
}
