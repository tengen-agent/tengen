// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModelsSettingsView } from "./ModelsSettingsView";
import type { ModelNetworkSettingsModel } from "./useModelNetworkSettingsModel";
import type { ModelTransportSettingsModel } from "./useModelTransportSettingsModel";
import type { ModelsSettingsModel } from "./useModelsSettingsModel";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../ai-assist", () => ({ SettingsAiAssist: () => null }));
vi.mock("@tengen-agent/theme-ui/settings", () => ({
	SettingsPageShellView: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("./ModelsDefaultModelSection", () => ({
	ModelsDefaultModelSection: () => <section data-testid="model-settings-section">default-model</section>,
}));
vi.mock("./ModelsAiServicesSection", () => ({
	ModelsAiServicesSection: () => <section data-testid="model-settings-section">ai-services</section>,
}));
vi.mock("./ModelTransportSettingsSection", () => ({
	ModelTransportSettingsSection: () => <section data-testid="model-settings-section">transport</section>,
}));
vi.mock("./ModelNetworkSettingsSection", () => ({
	ModelNetworkSettingsSection: () => <section data-testid="model-settings-section">network</section>,
}));

describe("ModelsSettingsView", () => {
	it("places the default model first and the transport and network sections after configured AI services", () => {
		const model = {
			config: { providers: {} },
			saveConfig: vi.fn(),
		} as unknown as ModelsSettingsModel;
		const transport = {} as ModelTransportSettingsModel;
		const network = {} as ModelNetworkSettingsModel;

		render(<ModelsSettingsView model={model} transport={transport} network={network} />);

		expect(screen.getAllByTestId("model-settings-section").map((section) => section.textContent)).toEqual([
			"default-model",
			"ai-services",
			"transport",
			"network",
		]);
	});
});
