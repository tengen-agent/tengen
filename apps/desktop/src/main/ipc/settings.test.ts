import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcRenderer, WebUtils } from "electron";
import { expect, it, vi } from "vitest";
import { createSystemApi } from "../../preload/apis/system.js";

const { handlers, agentSettings } = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	agentSettings: { theme: "dark" },
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
		removeHandler: (name: string) => handlers.delete(name),
	},
}));
vi.mock("../agent-settings/settings-document-store.js", () => ({ readAgentSettingsDocument: () => agentSettings }));
vi.mock("../models/presets/sync.js", () => ({ startPresetModelsAutoSync: () => vi.fn() }));
vi.mock("../models/model-settings-host.js", () => ({ startModelsConfigWatcher: () => vi.fn() }));
vi.mock("../models/magpie-handover.js", () => ({ startLegacyMagpieMigration: vi.fn() }));

it("通过设置桥接保存 HTTP/3 只更新桌面配置，注销后不再接受调用", async () => {
	const home = await mkdtemp(join(tmpdir(), "tengen-http3-ipc-"));
	vi.stubEnv("TENGEN_HOME", home);
	try {
		vi.resetModules();
		const { configureChromiumHttp3 } = await import("../bootstrap/chromium-http3.js");
		const switches = new Set<string>();
		configureChromiumHttp3(
			{
				appendSwitch: (key) => {
					switches.add(key);
				},
				hasSwitch: (key) => switches.has(key),
			},
			home,
			false,
		);
		const { registerSettingsIpc } = await import("./settings.js");
		const dispose = registerSettingsIpc();
		const ipc = {
			invoke: async (name: string, ...args: unknown[]) => {
				const handler = handlers.get(name);
				if (!handler) throw new Error(`Missing handler: ${name}`);
				return handler({}, ...args);
			},
		};
		const { settings } = createSystemApi(ipc as unknown as IpcRenderer, {} as WebUtils);
		try {
			expect((await settings.getChromiumHttp3()).enabled).toBe(false);
			expect(await settings.setChromiumHttp3(true)).toMatchObject({ enabled: true, restartRequired: true });
			expect((await settings.getChromiumHttp3()).enabledAtLaunch).toBe(false);
			expect(JSON.parse(await readFile(join(home, "desktop-config.json"), "utf8"))).toMatchObject({
				chromiumHttp3: true,
			});
			expect(agentSettings).toEqual({ theme: "dark" });
		} finally {
			dispose();
		}
		await expect(settings.getChromiumHttp3()).rejects.toThrow("Missing handler");
		await expect(settings.setChromiumHttp3(false)).rejects.toThrow("Missing handler");
	} finally {
		vi.unstubAllEnvs();
		await rm(home, { recursive: true, force: true });
	}
});
