/**
 * @vitest-environment jsdom
 */
import settingsZh from "@/shared/i18n/locales/zh/settings.json";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@/shared/notification-preferences";
import type { AvailableTerminalShell, TerminalShellId } from "@/shared/terminal-ipc";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeneralSettings } from "./GeneralSettings";

interface RenderOptions {
	availableShells: readonly AvailableTerminalShell[];
	configuredShell?: TerminalShellId;
}

async function renderGeneralSettings({ availableShells, configuredShell }: RenderOptions) {
	const i18n = createInstance();
	await i18n.init({ lng: "zh", resources: { zh: { settings: settingsZh } } });
	const store = createStore();
	const savedPatches: Array<Record<string, unknown>> = [];

	const savedHttp3: boolean[] = [];
	const events: unknown[] = [];
	const initial = { enabled: false, enabledAtLaunch: false, restartRequired: false, disabledByCommandLine: false };
	vi.stubGlobal("tengen", {
		appMonitor: { recordEvent: (event: unknown) => events.push(event) },
		settings: {
			getChromiumHttp3: async () => initial,
			setChromiumHttp3: async (enabled: boolean) => {
				savedHttp3.push(enabled);
				return { ...initial, enabled, restartRequired: enabled };
			},
		},
		config: {
			get: async () => ({
				notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
				terminalShell: configuredShell,
			}),
			set: async (patch: Record<string, unknown>) => {
				savedPatches.push(patch);
			},
		},
		models: { get: async () => ({ providers: {} }) },
		terminal: {
			availableShells: async () => [...availableShells],
		},
	});

	render(
		<Provider store={store}>
			<I18nextProvider i18n={i18n}>
				<GeneralSettings />
			</I18nextProvider>
		</Provider>,
	);

	return { savedPatches, savedHttp3, events, user: userEvent.setup() };
}

describe("GeneralSettings", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("代理关闭时仍可独立切换 HTTP/3，切回启动状态后不再提示重启", async () => {
		const { user, savedHttp3, events, savedPatches } = await renderGeneralSettings({ availableShells: [] });
		const proxy = await screen.findByRole("switch", { name: settingsZh.proxy.enableTitle });
		expect(proxy.getAttribute("aria-checked")).toBe("false");
		const toggle = screen.getByRole("switch", { name: /HTTP\/3/ });
		expect(screen.getByRole("heading", { name: settingsZh.chromiumNetwork.networkTitle }).id).toBe("general-network-protocol");
		await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
		await user.click(toggle);
		expect(await screen.findByText(settingsZh.chromiumNetwork.http3RestartRequired)).toBeTruthy();
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		expect(events).toContainEqual({ type: "settings.changed", tab: "general", action: "changed", target: "http3", value: "true" });
		await user.click(toggle);
		await waitFor(() => expect(screen.queryByText(settingsZh.chromiumNetwork.http3RestartRequired)).toBeNull());
		expect(screen.getByRole("button", { name: settingsZh.chromiumNetwork.http3Description })).toBeTruthy();
		expect(savedHttp3).toEqual([true, false]);
		expect(savedPatches).toEqual([]);
	});

	it("仅列出本机检测到的终端并按优先级默认选中，切换后持久化配置", async () => {
		const { savedPatches, user } = await renderGeneralSettings({
			availableShells: [
				{ id: "pwsh", path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
				{ id: "powershell", path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
				{ id: "cmd", path: "C:\\Windows\\System32\\cmd.exe" },
				{ id: "git-bash", path: "C:\\Program Files\\Git\\bin\\bash.exe" },
			],
		});

		const trigger = await screen.findByRole("button", { name: settingsZh.terminalShell });
		expect(trigger.textContent).toContain("PowerShell 7 (pwsh)");

		await user.click(trigger);
		expect(screen.getByRole("button", { name: "Windows PowerShell 5" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "命令提示符 (cmd)" })).toBeTruthy();
		const gitBashOption = screen.getByRole("button", { name: "Git Bash" });
		expect(gitBashOption.getAttribute("title")).toBe("C:\\Program Files\\Git\\bin\\bash.exe");

		await user.click(gitBashOption);

		await waitFor(() => {
			expect(trigger.textContent).toContain("Git Bash");
		});
		expect(savedPatches).toContainEqual({ terminalShell: "git-bash" });
	});

	it("本机未安装 pwsh 7 时不展示该选项，并按 pwsh 5 > cmd > git-bash 回退默认选中", async () => {
		const { user } = await renderGeneralSettings({
			availableShells: [
				{ id: "powershell", path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
				{ id: "cmd", path: "C:\\Windows\\System32\\cmd.exe" },
			],
			configuredShell: "git-bash",
		});

		const trigger = await screen.findByRole("button", { name: settingsZh.terminalShell });
		// 已保存的 git-bash 不在本机检测列表中，自动回退到当前最高优先级 pwsh 5
		expect(trigger.textContent).toContain("Windows PowerShell 5");

		await user.click(trigger);
		expect(screen.queryByRole("button", { name: "PowerShell 7 (pwsh)" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Git Bash" })).toBeNull();
		expect(screen.getByRole("button", { name: "命令提示符 (cmd)" })).toBeTruthy();
	});

	it("保留 App 引导入口，且不再展示版本更新与开发者设置项", async () => {
		await renderGeneralSettings({ availableShells: [] });

		expect(await screen.findByRole("button", { name: settingsZh.startAppGuideAction })).toBeTruthy();
		expect(screen.queryByText(settingsZh.appVersion)).toBeNull();
		expect(screen.queryByText(settingsZh.debugMode)).toBeNull();
		expect(screen.queryByText(settingsZh.exportDiagnostics)).toBeNull();
	});
});
