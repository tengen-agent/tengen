import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";
import { onIpcEvent } from "./helper.js";

const DOWNLOAD_CHANNELS = {
	START: "tengen:downloads:start",
	PAUSE: "tengen:downloads:pause",
	RESUME: "tengen:downloads:resume",
	CANCEL: "tengen:downloads:cancel",
	REMOVE: "tengen:downloads:remove",
	LIST: "tengen:downloads:list",
	OPEN_FILE: "tengen:downloads:open-file",
	SHOW_IN_FOLDER: "tengen:downloads:show-in-folder",
	GET_DEFAULT_DIR: "tengen:downloads:get-default-dir",
	EVENT: "tengen:downloads:event",
} as const;

export function createDownloadsApi(ipc: IpcRenderer): Pick<DesktopApi, "downloads"> {
	return {
		downloads: {
			start: (params) => ipc.invoke(DOWNLOAD_CHANNELS.START, params),
			pause: (id) => ipc.invoke(DOWNLOAD_CHANNELS.PAUSE, id),
			resume: (id) => ipc.invoke(DOWNLOAD_CHANNELS.RESUME, id),
			cancel: (id) => ipc.invoke(DOWNLOAD_CHANNELS.CANCEL, id),
			remove: (id, deleteFile) => ipc.invoke(DOWNLOAD_CHANNELS.REMOVE, id, deleteFile),
			list: () => ipc.invoke(DOWNLOAD_CHANNELS.LIST),
			openFile: (id) => ipc.invoke(DOWNLOAD_CHANNELS.OPEN_FILE, id),
			showInFolder: (id) => ipc.invoke(DOWNLOAD_CHANNELS.SHOW_IN_FOLDER, id),
			getDefaultDir: () => ipc.invoke(DOWNLOAD_CHANNELS.GET_DEFAULT_DIR),
			onEvent: (handler) => onIpcEvent(ipc, DOWNLOAD_CHANNELS.EVENT, handler),
		},
	};
}
