import { SettingsSidebarView } from "@tengen-agent/theme-ui/settings";
import { prefetchSettingsTab } from "./settings-tab-loaders";
import type { ActiveSettingsTab, SettingsPageModel } from "./types";

export interface SettingsSidebarProps {
	model: SettingsPageModel;
}

export function SettingsSidebar({ model }: SettingsSidebarProps): JSX.Element {
	return (
		<SettingsSidebarView
			activeTab={model.activeTab}
			betaBadgeLabel={model.betaBadgeLabel}
			narrow={model.narrow}
			onSelectTab={(tab) => model.onSelectTab(tab as ActiveSettingsTab)}
			onTabIntent={prefetchSettingsTab}
			tabs={model.tabs}
			title={model.title}
		/>
	);
}
