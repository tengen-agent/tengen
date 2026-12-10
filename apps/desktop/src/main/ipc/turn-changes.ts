import { ipcMain, type WebContents } from "electron";
import {
	TURN_CHANGES_STATE_UPDATED_CHANNEL,
	type TurnChangesApplyFilesRequest,
	type TurnChangesGetDiffRequest,
	type TurnChangesSaveFeedbackRequest,
} from "../../shared/turn-changes.js";
import { getDesktopTurnChangesService, subscribeTurnChangesStateUpdated } from "../turn-changes/index.js";

const CHANNELS = {
	GET_SESSION_STATE: "tengen:turn-changes:get-session-state",
	GET_FILE_DIFF: "tengen:turn-changes:get-file-diff",
	APPLY_FILES: "tengen:turn-changes:apply-files",
	SAVE_FEEDBACK: "tengen:turn-changes:save-feedback",
} as const;

function assertNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Invalid turn-changes parameter: ${field}`);
	}
	return value;
}

export function registerTurnChangesIpc(webContents: WebContents): () => void {
	const service = getDesktopTurnChangesService();

	ipcMain.handle(CHANNELS.GET_SESSION_STATE, async (_event, sessionPath: unknown) => {
		return service.getSessionState(assertNonEmptyString(sessionPath, "sessionPath"));
	});

	ipcMain.handle(CHANNELS.GET_FILE_DIFF, async (_event, request: TurnChangesGetDiffRequest) => {
		assertNonEmptyString(request?.sessionPath, "sessionPath");
		assertNonEmptyString(request?.turnId, "turnId");
		assertNonEmptyString(request?.path, "path");
		return service.getFileDiff(request);
	});

	ipcMain.handle(CHANNELS.APPLY_FILES, async (_event, request: TurnChangesApplyFilesRequest) => {
		assertNonEmptyString(request?.sessionPath, "sessionPath");
		assertNonEmptyString(request?.cwd, "cwd");
		assertNonEmptyString(request?.turnId, "turnId");
		if (!Array.isArray(request?.paths)) throw new Error("Invalid turn-changes parameter: paths");
		if (request.direction !== "revert" && request.direction !== "restore") {
			throw new Error("Invalid turn-changes parameter: direction");
		}
		return service.applyFiles(request);
	});

	ipcMain.handle(CHANNELS.SAVE_FEEDBACK, async (_event, request: TurnChangesSaveFeedbackRequest) => {
		assertNonEmptyString(request?.sessionPath, "sessionPath");
		assertNonEmptyString(request?.turnId, "turnId");
		if (!request?.feedback || typeof request.feedback !== "object") {
			throw new Error("Invalid turn-changes parameter: feedback");
		}
		return service.saveFeedback(request);
	});

	const unsubscribe = subscribeTurnChangesStateUpdated((payload) => {
		if (!webContents.isDestroyed()) {
			webContents.send(TURN_CHANGES_STATE_UPDATED_CHANNEL, payload);
		}
	});

	return () => {
		unsubscribe();
		for (const channel of Object.values(CHANNELS)) {
			ipcMain.removeHandler(channel);
		}
	};
}
