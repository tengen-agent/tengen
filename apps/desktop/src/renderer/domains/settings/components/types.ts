import type { SettingsTab } from "@shared/store/atoms";

export type ActiveSettingsTab = Exclude<SettingsTab, "mcp" | "extensions">;

export interface SettingsNavigationItem {
	beta?: boolean;
	group?: string;
	groupLabel?: string;
	icon: string;
	iconTone?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
	key: ActiveSettingsTab;
	label: string;
	title?: string;
}

export interface SettingsPageModel {
	activeTab: ActiveSettingsTab;
	betaBadgeLabel: string;
	narrow: boolean;
	onSelectTab: (tab: ActiveSettingsTab) => void;
	tabs: readonly SettingsNavigationItem[];
	title: string;
}
