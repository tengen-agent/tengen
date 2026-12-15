import { SettingRow, SettingSection } from "@tengen-agent/theme-ui/settings";
import { Switch } from "@tengen-agent/ui";
import { SETTINGS_SECTION } from "../registry";
import type { ChromiumNetworkSettingsModel } from "./useChromiumNetworkSettingsModel";

export function ChromiumNetworkSettingsSection({ model }: { model: ChromiumNetworkSettingsModel }): JSX.Element {
	return (
		<SettingSection
			title={model.labels.title}
			section={SETTINGS_SECTION["general-network-protocol"]}
			description={model.labels.description}
		>
			<SettingRow title={model.labels.http3Title} description={model.labels.http3Description} border={false}>
				<Switch
					checked={model.http3Enabled}
					onCheckedChange={(checked) => void model.actions.setHttp3Enabled(checked)}
					disabled={model.disabled}
					aria-label={model.labels.http3Title}
				/>
			</SettingRow>
			{model.labels.status && (
				<p role="status" className="px-4 pb-2.5 text-[12px] text-muted-foreground">
					{model.labels.status}
				</p>
			)}
		</SettingSection>
	);
}
