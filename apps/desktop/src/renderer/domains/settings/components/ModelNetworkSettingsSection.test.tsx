// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelHttp3Settings } from "../../../../shared/model-http3";
import { ModelNetworkSettingsSection } from "./ModelNetworkSettingsSection";
import { useModelNetworkSettingsModel } from "./useModelNetworkSettingsModel";

const toasts = vi.hoisted(() => [] as unknown[]);

vi.mock("react-i18next", () => {
	const t = (key: string) => key;
	return { useTranslation: () => ({ t }) };
});
vi.mock("./recordSettingsUsage", () => ({ recordSettingsUsage: vi.fn() }));
vi.mock("@shared/store/atoms", () => ({ showToast: (toast: unknown) => toasts.push(toast) }));
vi.mock("../registry", () => ({ SETTINGS_SECTION: { "models-network": { id: "models-network" } } }));
vi.mock("@tengen-agent/theme-ui/settings", () => ({
	SettingSection: ({ title, children }: { title: string; children: React.ReactNode }) => (
		<section aria-label={title}>{children}</section>
	),
	SettingRow: ({ description, children }: { description?: string; children: React.ReactNode }) => (
		<div>
			<p>{description}</p>
			{children}
		</div>
	),
}));

function Subject(): JSX.Element {
	return <ModelNetworkSettingsSection model={useModelNetworkSettingsModel()} />;
}

/** 假的主进程设置存储：`saved` 记录最后一次落盘的偏好。 */
function installSettings(initial: ModelHttp3Settings, options: { failSave?: boolean } = {}): { saved?: boolean } {
	const store: { saved?: boolean } = {};
	(window as unknown as { tengen: unknown }).tengen = {
		settings: {
			getModelHttp3: async () => initial,
			setModelHttp3: async (enabled: boolean): Promise<ModelHttp3Settings> => {
				if (options.failSave) throw new Error("disk full");
				store.saved = enabled;
				return { enabled, restartRequired: enabled !== initial.enabled };
			},
		},
	};
	return store;
}

describe("model network settings", () => {
	beforeEach(() => {
		toasts.length = 0;
	});

	it("shows HTTP/3 off by default and asks for a restart after the user turns it on", async () => {
		const store = installSettings({ enabled: false, restartRequired: false });
		render(<Subject />);

		const toggle = await screen.findByRole("switch", { name: "modelSettings.http3Label" });
		await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByText("modelSettings.http3Description")).toBeTruthy();

		await userEvent.click(toggle);

		await waitFor(() => expect(screen.getByText("modelSettings.http3RestartRequired")).toBeTruthy());
		expect(store.saved).toBe(true);
		expect(toggle.getAttribute("aria-checked")).toBe("true");
	});

	it("restores the previous state and reports the error when saving fails", async () => {
		const store = installSettings({ enabled: false, restartRequired: false }, { failSave: true });
		render(<Subject />);

		const toggle = await screen.findByRole("switch", { name: "modelSettings.http3Label" });
		await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
		await userEvent.click(toggle);

		await waitFor(() => expect(toasts).toEqual([{ variant: "error", message: "modelSettings.http3SaveFailed" }]));
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(store.saved).toBeUndefined();
	});
});
