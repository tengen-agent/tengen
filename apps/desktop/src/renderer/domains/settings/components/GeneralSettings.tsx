import { GeneralSettingsView } from "./GeneralSettingsView";
import { useChromiumNetworkSettingsModel } from "./useChromiumNetworkSettingsModel";
import { useGeneralSettingsModel } from "./useGeneralSettingsModel";
import { useProxySettingsModel } from "./useProxySettingsModel";

export function GeneralSettings(): JSX.Element {
	const model = useGeneralSettingsModel();
	const proxy = useProxySettingsModel();
	const chromium = useChromiumNetworkSettingsModel();
	return <GeneralSettingsView model={model} proxy={proxy} chromium={chromium} />;
}
