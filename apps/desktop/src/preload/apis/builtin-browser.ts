import type { IpcRenderer, IpcRendererEvent } from "electron";
import type { BrowserHostEvent, BuiltinBrowserApi } from "../../shared/builtin-browser.js";

const BUILTIN_BROWSER_EVENT_CHANNEL = "tengen:builtin-browser:event";

export function createBuiltinBrowserApi(ipc: IpcRenderer): { browser: BuiltinBrowserApi } {
	return {
		browser: {
			listTabs: (workspaceId) => ipc.invoke("tengen:builtin-browser:list-tabs", workspaceId),
			createTab: (input) => ipc.invoke("tengen:builtin-browser:create-tab", input),
			closeTab: (workspaceId, tabId) => ipc.invoke("tengen:builtin-browser:close-tab", { workspaceId, tabId }),
			selectTab: (workspaceId, tabId) => ipc.invoke("tengen:builtin-browser:select-tab", { workspaceId, tabId }),
			navigate: (input) => ipc.invoke("tengen:builtin-browser:navigate", input),
			action: (workspaceId, tabId, action) =>
				ipc.invoke("tengen:builtin-browser:action", { workspaceId, tabId, action }),
			setAudioMuted: (workspaceId, tabId, muted) =>
				ipc.invoke("tengen:builtin-browser:set-audio-muted", { workspaceId, tabId, muted }),
			openExternal: (workspaceId, tabId) =>
				ipc.invoke("tengen:builtin-browser:open-external", { workspaceId, tabId }),
			setPresentation: (input) => ipc.invoke("tengen:builtin-browser:set-presentation", input),
			hidePresentation: () => ipc.invoke("tengen:builtin-browser:hide-presentation"),
			captureSnapshot: (workspaceId, tabId) =>
				ipc.invoke("tengen:builtin-browser:capture-snapshot", { workspaceId, tabId }),
			onEvent: (listener) => {
				const handler = (_event: IpcRendererEvent, payload: BrowserHostEvent) => listener(payload);
				ipc.on(BUILTIN_BROWSER_EVENT_CHANNEL, handler);
				return () => {
					ipc.removeListener(BUILTIN_BROWSER_EVENT_CHANNEL, handler);
				};
			},
		},
	};
}
