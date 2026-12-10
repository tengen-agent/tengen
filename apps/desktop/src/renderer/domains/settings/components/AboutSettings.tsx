import { useUpdateCheckerModel } from "@shared/hooks/useUpdateCheckerModel";
import { UpdateCheckerAction } from "@tengen-agent/theme-ui/overlays";
import { SETTINGS_SECTION } from "../registry";
import { AboutSettingsView } from "./AboutSettingsView";
import { useAboutSettingsModel } from "./useAboutSettingsModel";

export function AboutSettings(): JSX.Element {
	const model = useAboutSettingsModel();
	const updates = useUpdateCheckerModel();

	return (
		<AboutSettingsView
			labels={model.labels}
			sections={{
				updates: SETTINGS_SECTION["about-updates"],
				developer: SETTINGS_SECTION["about-developer"],
			}}
			updatesDescription={updates.statusText}
			updatesAction={
				<UpdateCheckerAction
					checking={updates.checking}
					labels={updates.labels}
					onCheck={updates.onCheck}
					onViewCurrent={updates.onViewCurrent}
					phase={updates.phase}
					progress={updates.progress}
					releasePageAction={updates.releasePageAction}
				/>
			}
			debugMode={model.debugMode}
			onDebugChange={model.actions.toggleDebug}
			onExportDiagnostics={model.actions.exportDiagnostics}
		/>
	);
}
