import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PET_CONFIG } from "../../shared/pet-config.js";
import { PET_CLICK_CHANNEL, type PetBridge } from "../../shared/pet-ipc.js";
import { registerPetIpc } from "./pet.js";
import "../../preload/pet.js";

type Handler = (event: unknown, value: unknown) => unknown;
const ipc = vi.hoisted(() => {
	const sender = { mainFrame: {} };
	return {
		sender,
		handlers: new Map<string, Handler>(),
		bridge: {} as PetBridge,
		visible: true,
		mainReveals: 0,
	};
});

vi.mock("electron", () => ({
	contextBridge: {
		exposeInMainWorld(name: string, api: PetBridge) {
			if (name === "tengenPet") ipc.bridge = api;
		},
	},
	ipcMain: {
		handle: (channel: string, handler: Handler) => ipc.handlers.set(channel, handler),
		removeHandler: (channel: string) => ipc.handlers.delete(channel),
	},
	ipcRenderer: {
		async invoke(channel: string, value: unknown) {
			const handler = ipc.handlers.get(channel);
			if (!handler) throw new Error(`No handler for ${channel}`);
			return handler({ sender: ipc.sender, senderFrame: ipc.sender.mainFrame }, value);
		},
	},
}));

const config = { ...DEFAULT_PET_CONFIG, enabled: true };
vi.mock("../pet-window.js", () => ({
	getPetWindow: () => ({ webContents: ipc.sender, isDestroyed: () => false, isVisible: () => ipc.visible }),
	getPetConfig: () => config,
}));
vi.mock("../window-manager.js", () => ({
	showMainWindow: () => {
		ipc.mainReveals++;
	},
}));
vi.mock("../pet-config-store.js", () => ({}));
vi.mock("../pet/pet-decorations.js", () => ({}));

describe("桌宠点击桥接", () => {
	let teardown: () => void;
	beforeEach(() => {
		Object.assign(config, DEFAULT_PET_CONFIG, { enabled: true });
		ipc.visible = true;
		ipc.mainReveals = 0;
		teardown = registerPetIpc();
	});
	afterEach(() => teardown());

	it("只在当前模式匹配时唤起一次，隐藏或停用后不唤起", async () => {
		for (const mode of ["off", "single-click", "double-click"] as const) {
			config.openMainWindowMode = mode;
			ipc.mainReveals = 0;
			await ipc.bridge.reportClick("single-click");
			expect(ipc.mainReveals).toBe(mode === "single-click" ? 1 : 0);
			await ipc.bridge.reportClick("double-click");
			expect(ipc.mainReveals).toBe(mode === "off" ? 0 : 1);
		}
		ipc.visible = false;
		await ipc.bridge.reportClick("double-click");
		ipc.visible = true;
		config.enabled = false;
		await ipc.bridge.reportClick("double-click");
		expect(ipc.mainReveals).toBe(1);
	});

	it("拒绝其他窗口、子框架和非法参数，注销后不能继续调用", async () => {
		config.openMainWindowMode = "single-click";
		const handler = ipc.handlers.get(PET_CLICK_CHANNEL);
		const sender = ipc.sender;
		const senderFrame = sender.mainFrame;
		for (const event of [
			{ sender: { mainFrame: senderFrame }, senderFrame },
			{ sender, senderFrame: {} },
		]) {
			expect(() => handler?.(event, "single-click")).toThrow("Untrusted");
		}
		for (const value of ["off", "unknown", 1, null]) {
			expect(() => handler?.({ sender, senderFrame }, value)).toThrow("Invalid pet click gesture");
		}
		teardown();
		await expect(ipc.bridge.reportClick("single-click")).rejects.toThrow("No handler");
		expect(ipc.mainReveals).toBe(0);
	});
});
