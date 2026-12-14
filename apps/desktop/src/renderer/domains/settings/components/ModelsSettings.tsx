import { ModelsSettingsView } from "./ModelsSettingsView";
import { useModelNetworkSettingsModel } from "./useModelNetworkSettingsModel";
import { useModelsSettingsModel } from "./useModelsSettingsModel";
export { InputField, SelectField } from "./SettingsFormFields";

export function ModelsSettings(): JSX.Element {
	const model = useModelsSettingsModel();
	const network = useModelNetworkSettingsModel();
	return <ModelsSettingsView model={model} network={network} />;
}
