import { type IpcMainInvokeEvent, ipcMain, type WebContents } from "electron";
import { SUBAGENT_SETTINGS_CHANNELS } from "../../shared/subagents-ipc.js";
import { onSubagentPluginsChanged, readDesktopSubagents, saveDesktopSubagents } from "../subagents/settings-service.js";

export function registerSubagentsIpc(owner: WebContents): () => void {
	let active = true;
	const assertTrusted = (event: IpcMainInvokeEvent) => {
		if (!active || owner.isDestroyed() || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
			throw new Error("SUBAGENT_ACCESS_DENIED");
		}
	};
	const notify = (revision: number) => {
		if (active && !owner.isDestroyed()) owner.send(SUBAGENT_SETTINGS_CHANNELS.CHANGED, revision);
	};
	const unsubscribe = onSubagentPluginsChanged(notify);
	ipcMain.handle(SUBAGENT_SETTINGS_CHANNELS.READ, (event) => {
		assertTrusted(event);
		return readDesktopSubagents();
	});
	ipcMain.handle(SUBAGENT_SETTINGS_CHANNELS.SAVE, async (event, revision: unknown, draft: unknown) => {
		assertTrusted(event);
		if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
			throw new Error("SUBAGENT_CONFIG_INVALID");
		}
		const saved = await saveDesktopSubagents(revision, draft);
		notify(saved.revision);
		return saved;
	});
	return () => {
		active = false;
		unsubscribe();
		ipcMain.removeHandler(SUBAGENT_SETTINGS_CHANNELS.READ);
		ipcMain.removeHandler(SUBAGENT_SETTINGS_CHANNELS.SAVE);
	};
}
