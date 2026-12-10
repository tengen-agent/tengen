import type { IpcRenderer, IpcRendererEvent } from "electron";
import { TURN_CHANGES_STATE_UPDATED_CHANNEL, type TurnChangesStateUpdatedEvent } from "../../shared/turn-changes.js";
import type { DesktopApi } from "../api.js";

const CHANNELS = {
	GET_SESSION_STATE: "tengen:turn-changes:get-session-state",
	GET_FILE_DIFF: "tengen:turn-changes:get-file-diff",
	APPLY_FILES: "tengen:turn-changes:apply-files",
	SAVE_FEEDBACK: "tengen:turn-changes:save-feedback",
} as const;

export function createTurnChangesApi(ipc: IpcRenderer): Pick<DesktopApi, "turnChanges"> {
	return {
		turnChanges: {
			getSessionState: (sessionPath) => ipc.invoke(CHANNELS.GET_SESSION_STATE, sessionPath),
			getFileDiff: (request) => ipc.invoke(CHANNELS.GET_FILE_DIFF, request),
			applyFiles: (request) => ipc.invoke(CHANNELS.APPLY_FILES, request),
			saveFeedback: (request) => ipc.invoke(CHANNELS.SAVE_FEEDBACK, request),
			onStateUpdated: (listener) => {
				const handler = (_event: IpcRendererEvent, payload: TurnChangesStateUpdatedEvent): void =>
					listener(payload);
				ipc.on(TURN_CHANGES_STATE_UPDATED_CHANNEL, handler);
				return () => ipc.removeListener(TURN_CHANGES_STATE_UPDATED_CHANNEL, handler);
			},
		},
	};
}
