import type { IpcRenderer } from "electron";
import { SUBAGENT_SETTINGS_CHANNELS } from "../../shared/subagents-ipc.js";
import type { DesktopSubagentsApi } from "../api-types/subagents.js";
import { onIpcEvent } from "./helper.js";

export function createSubagentsApi(ipc: IpcRenderer): { subagents: DesktopSubagentsApi } {
	return {
		subagents: {
			read: () => ipc.invoke(SUBAGENT_SETTINGS_CHANNELS.READ),
			save: (expectedRevision, draft) => ipc.invoke(SUBAGENT_SETTINGS_CHANNELS.SAVE, expectedRevision, draft),
			onChanged: (listener) =>
				onIpcEvent<unknown>(ipc, SUBAGENT_SETTINGS_CHANNELS.CHANGED, (revision) => {
					if (typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0) listener(revision);
				}),
		},
	};
}
