import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";

export function createStorageApi(ipc: IpcRenderer): Pick<DesktopApi, "storage"> {
	return {
		storage: {
			scan: () => ipc.invoke("tengen:storage:scan"),
			getLastScan: () => ipc.invoke("tengen:storage:get-last-scan"),
			clean: (ids) => ipc.invoke("tengen:storage:clean", ids),
			trashOwner: (path) => ipc.invoke("tengen:storage:trash-owner", path),
		},
	};
}
