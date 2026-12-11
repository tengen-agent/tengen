import { dirname, join } from "node:path";
import {
	getTengenHomePath,
	readTengenBootstrapPointer,
	resolveUpdateCacheDir,
	resolveWindowsUpdateStoreRoot,
	writePendingHomeMigration,
} from "@tengen/action-rpc";
import { app, ipcMain } from "electron";
import type { HomeMigrationStartRequest, UpdateCacheDirConfigRequest } from "../../shared/storage.js";
import { runQuitCleanup } from "../quit-cleanup.js";
import {
	cleanLegacyItemById,
	dismissLastMigrationReport,
	dismissLegacyItemById,
	getStorageLocationOverview,
	preflightHomeMigration,
	updateCacheDirConfig,
} from "../storage/home-migration-service.js";
import { getDesktopStorageService } from "../storage/host.js";

const STORAGE_CHANNELS = {
	SCAN: "tengen:storage:scan",
	GET_LAST_SCAN: "tengen:storage:get-last-scan",
	CLEAN: "tengen:storage:clean",
	TRASH_OWNER: "tengen:storage:trash-owner",
	GET_LOCATION_OVERVIEW: "tengen:storage:get-location-overview",
	PREFLIGHT_MIGRATION: "tengen:storage:preflight-migration",
	START_MIGRATION: "tengen:storage:start-migration",
	SET_UPDATE_CACHE_DIR: "tengen:storage:set-update-cache-dir",
	CLEAN_LEGACY_ITEM: "tengen:storage:clean-legacy-item",
	DISMISS_LEGACY_ITEM: "tengen:storage:dismiss-legacy-item",
	DISMISS_MIGRATION_REPORT: "tengen:storage:dismiss-migration-report",
} as const;

function resolveInstallDirectory(): string | undefined {
	if (!app.isPackaged) return undefined;
	return dirname(app.getPath("exe"));
}

export function registerStorageIpc(): () => void {
	ipcMain.handle(STORAGE_CHANNELS.SCAN, () => getDesktopStorageService().scan());
	ipcMain.handle(STORAGE_CHANNELS.GET_LAST_SCAN, () => getDesktopStorageService().getLastScan());
	ipcMain.handle(STORAGE_CHANNELS.CLEAN, (_event, ids: unknown) => {
		if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) {
			throw new Error("Invalid storage item ids");
		}
		return getDesktopStorageService().clean(ids, "settings");
	});
	ipcMain.handle(STORAGE_CHANNELS.TRASH_OWNER, (_event, path: unknown) => {
		if (typeof path !== "string") throw new Error("Invalid storage owner path");
		return getDesktopStorageService().trashOwner(path);
	});
	ipcMain.handle(STORAGE_CHANNELS.GET_LOCATION_OVERVIEW, () =>
		getStorageLocationOverview({
			tengenHome: getTengenHomePath(),
			userDataDir: app.getPath("userData"),
		}),
	);
	ipcMain.handle(STORAGE_CHANNELS.PREFLIGHT_MIGRATION, (_event, targetPath: unknown) => {
		if (typeof targetPath !== "string") throw new Error("Invalid migration target path");
		return preflightHomeMigration(targetPath, {
			currentHome: getTengenHomePath(),
			installDir: resolveInstallDirectory(),
		});
	});
	ipcMain.handle(STORAGE_CHANNELS.START_MIGRATION, async (_event, payload: unknown) => {
		if (typeof payload !== "object" || payload === null) throw new Error("Invalid migration request");
		const request = payload as Partial<HomeMigrationStartRequest>;
		if (
			typeof request.targetPath !== "string" ||
			(request.mode !== "copy-and-switch" && request.mode !== "switch-existing")
		) {
			throw new Error("Invalid migration request");
		}
		const currentHome = getTengenHomePath();
		const preflight = await preflightHomeMigration(request.targetPath, {
			currentHome,
			installDir: resolveInstallDirectory(),
		});
		if (!preflight.ok) {
			throw new Error(`Migration preflight failed: ${preflight.reason ?? "invalid"}`);
		}
		const pointer = readTengenBootstrapPointer();
		const updateDirsFollowHome = pointer?.updateDirsFollowHome ?? true;
		writePendingHomeMigration({
			fromHome: currentHome,
			toHome: preflight.targetPath,
			mode: request.mode,
			updateDirsFollowHome,
			legacyUserDataDir:
				app.isPackaged && app.getPath("userData") !== join(currentHome, "electron-user-data")
					? app.getPath("userData")
					: undefined,
		});
		(app as typeof app & { isQuitting?: boolean }).isQuitting = true;
		await runQuitCleanup();
		app.relaunch({ args: process.argv.slice(1) });
		app.exit(0);
	});
	ipcMain.handle(STORAGE_CHANNELS.SET_UPDATE_CACHE_DIR, (_event, payload: unknown) => {
		if (typeof payload !== "object" || payload === null) throw new Error("Invalid update cache dir request");
		const request = payload as Partial<UpdateCacheDirConfigRequest>;
		if (typeof request.followHome !== "boolean") throw new Error("Invalid update cache dir request");
		const tengenHome = getTengenHomePath();
		updateCacheDirConfig(
			{
				followHome: request.followHome,
				customDir: typeof request.customDir === "string" ? request.customDir : undefined,
			},
			{ tengenHome },
		);
		return getStorageLocationOverview({
			tengenHome,
			userDataDir: app.getPath("userData"),
		});
	});
	ipcMain.handle(STORAGE_CHANNELS.CLEAN_LEGACY_ITEM, (_event, id: unknown) => {
		if (typeof id !== "string" || !id.trim()) throw new Error("Invalid legacy cleanup item id");
		const activeHome = getTengenHomePath();
		return cleanLegacyItemById(id, {
			activeHome,
			activeUserDataDir: app.getPath("userData"),
			activeUpdateCacheDir: resolveUpdateCacheDir(activeHome),
			activeUpdateStoreRoot: process.platform === "win32" ? resolveWindowsUpdateStoreRoot(activeHome) : undefined,
			installDir: resolveInstallDirectory(),
		});
	});
	ipcMain.handle(STORAGE_CHANNELS.DISMISS_LEGACY_ITEM, (_event, id: unknown) => {
		if (typeof id !== "string" || !id.trim()) throw new Error("Invalid legacy cleanup item id");
		dismissLegacyItemById(id);
	});
	ipcMain.handle(STORAGE_CHANNELS.DISMISS_MIGRATION_REPORT, () => {
		dismissLastMigrationReport(getTengenHomePath());
	});
	return () => {
		for (const channel of Object.values(STORAGE_CHANNELS)) ipcMain.removeHandler(channel);
	};
}
