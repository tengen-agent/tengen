// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChromiumHttp3Settings } from "@/shared/chromium-http3";
import { ChromiumNetworkSettingsSection } from "./ChromiumNetworkSettingsSection";
import { useChromiumNetworkSettingsModel } from "./useChromiumNetworkSettingsModel";

const toasts = vi.hoisted(() => [] as unknown[]);
vi.mock("react-i18next", () => {
	const t = (key: string) => key;
	return { useTranslation: () => ({ t }) };
});
vi.mock("@shared/store/atoms", () => ({ showToast: (toast: unknown) => toasts.push(toast) }));

function Subject(): JSX.Element {
	return <ChromiumNetworkSettingsSection model={useChromiumNetworkSettingsModel()} />;
}

const initial: ChromiumHttp3Settings = {
	enabled: false,
	enabledAtLaunch: false,
	restartRequired: false,
	disabledByCommandLine: false,
};

function renderSection(getChromiumHttp3: () => Promise<ChromiumHttp3Settings>) {
	const setChromiumHttp3 = vi.fn(async (enabled: boolean) => ({ ...initial, enabled, restartRequired: enabled }));
	vi.stubGlobal("tengen", { settings: { getChromiumHttp3, setChromiumHttp3 } });
	render(<Subject />);
	const toggle = screen.getByRole("switch", { name: "chromiumNetwork.http3Label" });
	return { toggle, setChromiumHttp3, user: userEvent.setup() };
}

afterEach(() => {
	cleanup();
	toasts.length = 0;
	vi.unstubAllGlobals();
});

describe("Chromium 网络设置", () => {
	it("先展示只读开关，偏好读取完成后才允许更改", async () => {
		let resolve!: (settings: ChromiumHttp3Settings) => void;
		const loading = new Promise<ChromiumHttp3Settings>((done) => { resolve = done; });
		const { toggle } = renderSection(() => loading);
		expect(toggle.hasAttribute("disabled")).toBe(true);
		await act(async () => resolve({ ...initial, enabled: true, enabledAtLaunch: true }));
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		expect(toggle.hasAttribute("disabled")).toBe(false);
	});

	it("读取失败时保留只读状态并报错，避免覆盖未知偏好", async () => {
		const { toggle } = renderSection(async () => { throw new Error("read failed"); });
		await waitFor(() => expect(toasts).toEqual([{ variant: "error", message: "chromiumNetwork.http3LoadFailed" }]));
		expect(toggle.hasAttribute("disabled")).toBe(true);
	});

	it("外部启动参数优先于已保存的开启偏好，不要求反复重启", async () => {
		const { toggle } = renderSection(async () => ({ ...initial, enabled: true, disabledByCommandLine: true }));
		expect(await screen.findByText("chromiumNetwork.http3DisabledByCommandLine")).toBeTruthy();
		expect(screen.queryByText("chromiumNetwork.http3RestartRequired")).toBeNull();
		expect(toggle.hasAttribute("disabled")).toBe(true);
		expect(toggle.getAttribute("aria-checked")).toBe("false");
	});

	it("保存失败后恢复原值，用户可重试并收到重启提示", async () => {
		const { toggle, setChromiumHttp3, user } = renderSection(async () => initial);
		setChromiumHttp3.mockRejectedValueOnce(new Error("disk full"));
		await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
		await user.click(toggle);
		await waitFor(() => expect(toasts).toEqual([{ variant: "error", message: "chromiumNetwork.http3SaveFailed" }]));
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		await user.click(toggle);
		expect(await screen.findByText("chromiumNetwork.http3RestartRequired")).toBeTruthy();
		expect(toggle.getAttribute("aria-checked")).toBe("true");
	});
});
