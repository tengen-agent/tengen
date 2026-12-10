import { ipcMain, type WebContents } from "electron";
import { z } from "zod";
import {
	browserCreateTabInputSchema,
	browserNavigateInputSchema,
	browserNavigationActionSchema,
	browserPresentationInputSchema,
} from "../../shared/builtin-browser.js";
import type { BuiltinBrowserHost } from "../builtin-browser/browser-host.js";

export const BUILTIN_BROWSER_EVENT_CHANNEL = "tengen:builtin-browser:event";

const workspaceIdSchema = z.string().min(1);
const tabTargetSchema = z.object({
	workspaceId: z.string().min(1),
	tabId: z.string().min(1),
});
const tabActionSchema = tabTargetSchema.extend({
	action: browserNavigationActionSchema,
});
const tabMuteSchema = tabTargetSchema.extend({
	muted: z.boolean(),
});

function assertTrustedSender(owner: WebContents, event: Electron.IpcMainInvokeEvent): void {
	if (event.sender !== owner || event.senderFrame !== owner.mainFrame) {
		throw new Error("Untrusted built-in browser caller");
	}
}

export function registerBuiltinBrowserIpc(owner: WebContents, host: BuiltinBrowserHost): () => void {
	const channels = [
		"tengen:builtin-browser:list-tabs",
		"tengen:builtin-browser:create-tab",
		"tengen:builtin-browser:close-tab",
		"tengen:builtin-browser:select-tab",
		"tengen:builtin-browser:navigate",
		"tengen:builtin-browser:action",
		"tengen:builtin-browser:set-audio-muted",
		"tengen:builtin-browser:open-external",
		"tengen:builtin-browser:set-presentation",
		"tengen:builtin-browser:hide-presentation",
		"tengen:builtin-browser:capture-snapshot",
	] as const;

	ipcMain.handle("tengen:builtin-browser:list-tabs", (event, workspaceId: unknown) => {
		assertTrustedSender(owner, event);
		return host.listTabs(workspaceIdSchema.parse(workspaceId));
	});
	ipcMain.handle("tengen:builtin-browser:create-tab", (event, input: unknown) => {
		assertTrustedSender(owner, event);
		return host.createTab(browserCreateTabInputSchema.parse(input));
	});
	ipcMain.handle("tengen:builtin-browser:close-tab", (event, target: unknown) => {
		assertTrustedSender(owner, event);
		const { workspaceId, tabId } = tabTargetSchema.parse(target);
		return host.closeTab(workspaceId, tabId);
	});
	ipcMain.handle("tengen:builtin-browser:select-tab", (event, target: unknown) => {
		assertTrustedSender(owner, event);
		const { workspaceId, tabId } = tabTargetSchema.parse(target);
		return host.selectTab(workspaceId, tabId);
	});
	ipcMain.handle("tengen:builtin-browser:navigate", (event, input: unknown) => {
		assertTrustedSender(owner, event);
		return host.navigate(browserNavigateInputSchema.parse(input));
	});
	ipcMain.handle("tengen:builtin-browser:action", (event, input: unknown) => {
		assertTrustedSender(owner, event);
		const { workspaceId, tabId, action } = tabActionSchema.parse(input);
		host.action(workspaceId, tabId, action);
	});
	ipcMain.handle("tengen:builtin-browser:set-audio-muted", (event, input: unknown) => {
		assertTrustedSender(owner, event);
		const { workspaceId, tabId, muted } = tabMuteSchema.parse(input);
		return host.setAudioMuted(workspaceId, tabId, muted);
	});
	ipcMain.handle("tengen:builtin-browser:open-external", (event, target: unknown) => {
		assertTrustedSender(owner, event);
		const { workspaceId, tabId } = tabTargetSchema.parse(target);
		host.openExternal(workspaceId, tabId);
	});
	ipcMain.handle("tengen:builtin-browser:set-presentation", (event, input: unknown) => {
		assertTrustedSender(owner, event);
		host.setPresentation(browserPresentationInputSchema.parse(input));
	});
	ipcMain.handle("tengen:builtin-browser:hide-presentation", (event) => {
		assertTrustedSender(owner, event);
		host.hidePresentation();
	});
	ipcMain.handle("tengen:builtin-browser:capture-snapshot", (event, target: unknown) => {
		assertTrustedSender(owner, event);
		const { workspaceId, tabId } = tabTargetSchema.parse(target);
		return host.captureFrozenFrame(workspaceId, tabId, "jpeg");
	});

	const unsubscribe = host.onEvent((payload) => {
		if (!owner.isDestroyed()) {
			owner.send(BUILTIN_BROWSER_EVENT_CHANNEL, payload);
		}
	});

	return () => {
		unsubscribe();
		for (const channel of channels) {
			ipcMain.removeHandler(channel);
		}
	};
}
