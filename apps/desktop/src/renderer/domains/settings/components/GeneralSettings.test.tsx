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

	vi.stubGlobal("tengen", {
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

	return { savedPatches, user: userEvent.setup() };
}

describe("GeneralSettings 默认终端选择流程", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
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
