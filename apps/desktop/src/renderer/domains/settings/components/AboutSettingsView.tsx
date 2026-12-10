import { SettingRow, SettingSection, type SettingSectionMeta } from "@tengen-agent/theme-ui/settings";
import { Button, Switch } from "@tengen-agent/ui";
import type { JSX, ReactNode } from "react";
import type { AboutSettingsLabels } from "./useAboutSettingsModel";

export interface AboutSettingsViewProps {
	readonly labels: AboutSettingsLabels;
	readonly sections: {
		readonly updates: SettingSectionMeta;
		readonly developer: SettingSectionMeta;
	};
	readonly updatesDescription: string;
	readonly updatesAction: ReactNode;
	readonly updatesDetail?: ReactNode;
	readonly debugMode: boolean;
	readonly onDebugChange: (checked: boolean) => void;
	readonly onExportDiagnostics: () => void;
}

export function AboutSettingsView({
	labels,
	sections,
	updatesDescription,
	updatesAction,
	updatesDetail,
	debugMode,
	onDebugChange,
	onExportDiagnostics,
}: AboutSettingsViewProps): JSX.Element {
	return (
		<div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-4">
			<h1 className="mb-6 text-[20px] font-bold text-foreground">{labels.title}</h1>

			<SettingSection title={labels.sections.updates} section={sections.updates}>
				<SettingRow
					title={labels.appVersion}
					description={updatesDescription || undefined}
					border={Boolean(updatesDetail)}
				>
					{updatesAction}
				</SettingRow>
				{updatesDetail ? <div className="px-5 pb-4">{updatesDetail}</div> : null}
			</SettingSection>

			<SettingSection title={labels.sections.developer} section={sections.developer}>
				<SettingRow title={labels.debugMode} description={labels.debugModeDescription}>
					<Switch
						aria-label={labels.debugMode}
						checked={debugMode}
						onCheckedChange={onDebugChange}
					/>
				</SettingRow>
				<SettingRow
					title={labels.exportDiagnostics}
					description={labels.exportDiagnosticsDescription}
					border={false}
				>
					<Button variant="field" onClick={onExportDiagnostics}>
						{labels.export}
					</Button>
				</SettingRow>
			</SettingSection>
		</div>
	);
}
