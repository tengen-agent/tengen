import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";

export function createStorageApi(ipc: IpcRenderer): Pick<DesktopApi, "storage"> {
	return {
		storage: {
			scan: () => ipc.invoke("tengen:storage:scan"),
			getLastScan: () => ipc.invoke("tengen:storage:get-last-scan"),
			clean: (ids) => ipc.invoke("tengen:storage:clean", ids),
			trashOwner: (path) => ipc.invoke("tengen:storage:trash-owner", path),
			getLocationOverview: () => ipc.invoke("tengen:storage:get-location-overview"),
			preflightMigration: (targetPath) => ipc.invoke("tengen:storage:preflight-migration", targetPath),
			startMigration: (request) => ipc.invoke("tengen:storage:start-migration", request),
			setUpdateCacheDir: (request) => ipc.invoke("tengen:storage:set-update-cache-dir", request),
			cleanLegacyItem: (id) => ipc.invoke("tengen:storage:clean-legacy-item", id),
			dismissLegacyItem: (id) => ipc.invoke("tengen:storage:dismiss-legacy-item", id),
			dismissMigrationReport: () => ipc.invoke("tengen:storage:dismiss-migration-report"),
		},
	};
}
