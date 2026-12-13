import type { IpcRenderer, WebUtils } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createSystemApi } from "../../preload/apis/system.js";
import { registerRuntimesIpc } from "./runtimes.js";

const { document, handlers } = vi.hoisted(() => ({
	document: { theme: "dark" } as Record<string, unknown>,
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (key: string, handler: (...args: unknown[]) => unknown) => handlers.set(key, handler),
		removeHandler: (key: string) => handlers.delete(key),
	},
}));
vi.mock("../runtimes/manager.js", () => ({
	getRuntimeManager: () => {
		throw new Error("no install expected");
	},
}));
vi.mock("../agent-settings/settings-document-store.js", () => ({
	readAgentSettingsDocument: () => document,
	updateAgentSettingsDocument: (mutate: (settings: Record<string, unknown>) => void) => mutate(document),
}));

function connect(main: boolean) {
	const frame = {};
	const event = { senderFrame: main ? frame : {}, sender: { mainFrame: frame } };
	const ipc = {
		invoke: async (name: string, ...args: unknown[]) => {
			const handler = handlers.get(name);
			if (!handler) throw new Error(`Unexpected channel ${name}`);
			return handler(event, ...args);
		},
	};
	return createSystemApi(ipc as unknown as IpcRenderer, {} as WebUtils).runtimes;
}

describe("Agent 命令 Shell 配置", () => {
	it("仅允许主框架保存绝对路径，保留其他配置，并能清除与解绑", async () => {
		const dispose = registerRuntimesIpc();
		const settings = connect(true);
		try {
			expect(await settings.getShellPath()).toBeNull();
			await settings.setShellPath(process.execPath);
			await expect(connect(false).setShellPath(null)).rejects.toThrow(/Untrusted/);
			await expect(settings.setShellPath("relative")).rejects.toThrow(/absolute/);
			expect(await settings.getShellPath()).toBe(process.execPath);
			await settings.setShellPath(null);
			expect(document).toEqual({ theme: "dark" });
		} finally {
			dispose();
		}
		await expect(settings.getShellPath()).rejects.toThrow(/Unexpected channel/);
	});
});
