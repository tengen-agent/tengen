import { NOTIFICATION_SOUND_WAVEFORMS } from "@shared/audio/notification-sound-waveforms";
import { GeneralSettingsView as ThemeGeneralSettingsView } from "@tengen-agent/theme-ui/settings";
import { BUILTIN_NOTIFICATION_SOUND_IDS, isBuiltinNotificationSoundId } from "@/shared/notification-preferences";
import { SETTINGS_SECTION } from "../registry";
import { ChromiumNetworkSettingsSection } from "./ChromiumNetworkSettingsSection";
import { ProxySettingsSection } from "./ProxySettingsSection";
import type { ChromiumNetworkSettingsModel } from "./useChromiumNetworkSettingsModel";
import type { GeneralSettingsModel } from "./useGeneralSettingsModel";
import type { ProxySettingsModel } from "./useProxySettingsModel";

export interface GeneralSettingsViewProps {
	model: GeneralSettingsModel;
	proxy: ProxySettingsModel;
	chromium: ChromiumNetworkSettingsModel;
}

/** Thin host adapter for general preferences (no components/ui host chrome). */
export function GeneralSettingsView({ model, proxy, chromium }: GeneralSettingsViewProps): JSX.Element {

	return (
		<ThemeGeneralSettingsView
			labels={model.labels}
			sections={{
				basics: SETTINGS_SECTION["general-basics"],
				notifications: SETTINGS_SECTION["general-notifications"],
			}}
			workspacePath={model.workspacePath}
			onSelectWorkspace={() => void model.actions.selectWorkspace()}
			onResetWorkspace={() => void model.actions.resetWorkspace()}
			executionMode={model.executionMode}
			onExecutionModeChange={(mode) => void model.actions.changeExecutionMode(mode)}
			sandboxUnavailableReason={model.sandboxUnavailableReason}
			linkOpenTarget={model.linkOpenTarget}
			onLinkOpenTargetChange={model.actions.changeLinkOpenTarget}
			terminalShell={
				model.terminalShellOptions.length > 0
					? {
							title: model.labels.terminalShell,
							description: model.labels.terminalShellDescription,
							value: model.terminalShell,
							options: model.terminalShellOptions,
							onChange: (value) => void model.actions.changeTerminalShell(value),
						}
					: undefined
			}
			notifications={{
				sectionTitle: model.labels.sections.notifications,
				labels: {
					systemNotifications: model.labels.systemNotifications,
					systemNotificationsDescription: model.labels.systemNotificationsDescription,
					soundNotifications: model.labels.notificationSound,
					soundNotificationsDescription: model.labels.notificationSoundDescription,
					soundTiming: model.labels.notificationSoundTiming,
					soundPicker: model.labels.notificationSoundPicker,
					soundPickerDescription: model.labels.notificationSoundPickerDescription,
					close: model.labels.notificationSoundPickerClose,
					scopes: model.labels.notificationScopes,
				},
				notificationsEnabled: model.notificationsEnabled,
				soundEnabled: model.notificationPreferences.soundEnabled,
				soundScope: model.notificationPreferences.soundScope,
				soundId: model.notificationSoundId,
				soundOptions: BUILTIN_NOTIFICATION_SOUND_IDS.map((id) => ({
					id,
					label: model.labels.notificationSounds[id],
					description: model.labels.notificationSoundDescriptions[id],
					...NOTIFICATION_SOUND_WAVEFORMS[id],
				})),
				soundPlayback: model.notificationSoundPlayback,
				onNotificationsEnabledChange: model.actions.toggleNotifications,
				onSoundEnabledChange: model.actions.toggleSound,
				onSoundScopeChange: model.actions.changeNotificationSoundScope,
				onSoundSelect: (soundId) => {
					if (isBuiltinNotificationSoundId(soundId)) model.actions.changeNotificationSound(soundId);
				},
			}}
			onStartAppGuide={model.actions.startAppGuide}
			networkSection={
				<>
					<ProxySettingsSection model={proxy} />
					<ChromiumNetworkSettingsSection model={chromium} />
				</>
			}
		/>
	);
}
