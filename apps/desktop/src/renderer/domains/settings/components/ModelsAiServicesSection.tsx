import type { ModelsConfigData } from "@preload/api.js";
import { ModelsProvidersSection } from "./ModelsProvidersSection";
import type { ModelsSettingsModel } from "./useModelsSettingsModel";
import { usePresetProvidersSectionModel } from "./usePresetProvidersSectionModel";

export function ModelsAiServicesSection({
	config,
	model,
}: {
	config: ModelsConfigData;
	model: ModelsSettingsModel;
}): JSX.Element {
	const presetModel = usePresetProvidersSectionModel({ config, saveConfig: model.saveConfig });
	return <ModelsProvidersSection model={model} presetModel={presetModel} />;
}
