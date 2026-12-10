import { ModelsSettingsView } from "./ModelsSettingsView";
import { useModelNetworkSettingsModel } from "./useModelNetworkSettingsModel";
import { useModelTransportSettingsModel } from "./useModelTransportSettingsModel";
import { useModelsSettingsModel } from "./useModelsSettingsModel";
export { InputField, SelectField } from "./SettingsFormFields";

export function ModelsSettings(): JSX.Element {
	const model = useModelsSettingsModel();
	const transport = useModelTransportSettingsModel();
	const network = useModelNetworkSettingsModel();
	return <ModelsSettingsView model={model} transport={transport} network={network} />;
}
