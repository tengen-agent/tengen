// @vitest-environment jsdom
import { closeSettingsModal, openSettingsModal, settingsModalAtom } from "@shared/store/atoms";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { getDefaultStore } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import settings from "@/shared/i18n/locales/en/settings.json";
import project from "@/shared/i18n/locales/en/project.json";
import { SettingsMenu } from "./SettingsMenu";

const i18n = createInstance();
await i18n.init({ lng: "en", fallbackLng: "en", resources: { en: { settings, project } } });

vi.mock("@tengen-agent/theme-sdk", () => ({
	useThemeComponent: (_key: string, fallback: unknown) => fallback,
}));

beforeEach(() => {
	closeSettingsModal();
	vi.stubGlobal("tengen", {
		im: {
			subscribeStatus: async () => () => {},
			getStatus: async () => ({ transport: "offline" }),
		},
	});
});

afterEach(() => {
	cleanup();
	closeSettingsModal();
	vi.unstubAllGlobals();
});

function renderMenu(): void {
	render(
		<I18nextProvider i18n={i18n}>
			<SettingsMenu />
		</I18nextProvider>,
	);
}

describe("SettingsMenu", () => {
	it("opens the settings modal directly on the general tab instead of opening a dropdown", () => {
		renderMenu();
		const button = screen.getByRole("button", { name: "Settings" });
		expect(button.getAttribute("aria-haspopup")).toBeNull();
		fireEvent.click(button);
		expect(getDefaultStore().get(settingsModalAtom)).toEqual({ open: true, tab: "general" });
		expect(button.getAttribute("aria-pressed")).toBe("true");
	});

	it("shows the pressed state only while the settings modal is open", () => {
		openSettingsModal({ tab: "spaces" });
		renderMenu();
		expect(screen.getByRole("button", { name: "Settings" }).getAttribute("aria-pressed")).toBe("true");
		cleanup();
		closeSettingsModal();
		renderMenu();
		expect(screen.getByRole("button", { name: "Settings" }).getAttribute("aria-pressed")).not.toBe("true");
	});
});
