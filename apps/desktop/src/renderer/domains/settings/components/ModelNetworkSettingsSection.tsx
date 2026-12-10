import { SettingRow, SettingSection } from "@tengen-agent/theme-ui/settings";
import { Switch } from "@tengen-agent/ui";
import { SETTINGS_SECTION } from "../registry";
import type { ModelNetworkSettingsModel } from "./useModelNetworkSettingsModel";

export function ModelNetworkSettingsSection({ model }: { model: ModelNetworkSettingsModel }): JSX.Element {
	return (
		<SettingSection
			title={model.labels.title}
			section={SETTINGS_SECTION["models-network"]}
			description={model.labels.description}
		>
			<SettingRow title={model.labels.http3Title} description={model.labels.http3Description} border={false}>
				<Switch
					checked={model.http3Enabled}
					onCheckedChange={(checked) => void model.actions.setHttp3Enabled(checked)}
					disabled={model.loading || model.saving}
					aria-label={model.labels.http3Title}
				/>
			</SettingRow>
		</SettingSection>
	);
}
