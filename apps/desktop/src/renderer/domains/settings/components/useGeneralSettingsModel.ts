import { openSetupWizard } from "@domains/setup-wizard";
import type {
	BuiltinNotificationSoundId,
	DesktopNotificationPreferences,
	NotificationDeliveryScope,
	NotificationEventType,
} from "@preload/api";
import { playNotificationSound } from "@shared/audio/notification-sound-player";
import {
	type LinkOpenTarget,
	linkOpenTargetAtom,
	type SessionExecutionMode,
	sessionExecutionModeAtom,
	setLinkOpenTargetAtom,
	workspacePathAtom,
} from "@shared/store/atoms";
import type { NotificationSoundPlaybackView } from "@tengen-agent/theme-ui/settings";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_NOTIFICATION_PREFERENCES, DEFAULT_NOTIFICATION_SOUND_ID } from "@/shared/notification-preferences";
import { type AvailableTerminalShell, isTerminalShellId, type TerminalShellId } from "@/shared/terminal-ipc";
import { SETTINGS_SECTION } from "../registry";
import { recordSettingsUsage } from "./recordSettingsUsage";

export interface GeneralSettingsTerminalShellOption {
	readonly value: TerminalShellId;
	readonly label: string;
	readonly title: string;
}

export interface GeneralSettingsModel {
	actions: {
		changeExecutionMode: (mode: string) => Promise<void>;
		changeLinkOpenTarget: (target: LinkOpenTarget) => void;
		changeTerminalShell: (shell: string) => Promise<void>;
		resetWorkspace: () => Promise<void>;
		selectWorkspace: () => Promise<void>;
		startAppGuide: () => void;
		toggleNotifications: (checked: boolean) => void;
		toggleSound: (enabled: boolean) => void;
		changeNotificationSystemScope: (scope: NotificationDeliveryScope) => void;
		changeNotificationSoundScope: (scope: NotificationDeliveryScope) => void;
		changeNotificationSoundVolume: (volume: number) => void;
		changeNotificationEventSystem: (event: NotificationEventType, enabled: boolean) => void;
		changeNotificationSound: (soundId: BuiltinNotificationSoundId) => void;
	};
	executionMode: SessionExecutionMode;
	linkOpenTarget: LinkOpenTarget;
	labels: GeneralSettingsLabels;
	notificationsEnabled: boolean;
	notificationPreferences: DesktopNotificationPreferences;
	notificationSoundId: BuiltinNotificationSoundId;
	notificationSoundPlayback: NotificationSoundPlaybackView | null;
	sandboxUnavailableReason: string | null;
	terminalShell: TerminalShellId | "";
	terminalShellOptions: readonly GeneralSettingsTerminalShellOption[];
	workspacePath: string;
}

interface GeneralSettingsLabels {
	fullAccess: string;
	linkOpenTarget: string;
	linkOpenTargetDescription: string;
	linkOpenTargetBuiltin: string;
	linkOpenTargetSystem: string;
	reset: string;
	sandboxDescription: string;
	sandboxTitle: string;
	sections: {
		basics: string;
		notifications: string;
	};
	startAppGuide: string;
	startAppGuideAction: string;
	startAppGuideDescription: string;
	systemNotifications: string;
	systemNotificationsDescription: string;
	notificationSound: string;
	notificationSoundDescription: string;
	notificationSystemTiming: string;
	notificationSoundTiming: string;
	notificationSoundVolume: string;
	notificationEvents: string;
	notificationEventCompleted: string;
	notificationEventFailed: string;
	notificationEventActionRequired: string;
	notificationSystemBanner: string;
	notificationSoundPicker: string;
	notificationSoundPickerDescription: string;
	notificationSoundPickerClose: string;
	notificationScopes: Record<NotificationDeliveryScope, string>;
	notificationSounds: Record<BuiltinNotificationSoundId, string>;
	notificationSoundDescriptions: Record<BuiltinNotificationSoundId, string>;
	title: string;
	terminalShell: string;
	terminalShellDescription: string;
	useSandbox: string;
	workspaceDescription: string;
	workspaceTitle: string;
}

export function useGeneralSettingsModel(): GeneralSettingsModel {
	const { t } = useTranslation("settings");
	const [workspacePath, setWorkspacePath] = useAtom(workspacePathAtom);
	const [executionMode, setExecutionMode] = useAtom(sessionExecutionModeAtom);
	const linkOpenTarget = useAtomValue(linkOpenTargetAtom);
	const setLinkOpenTarget = useSetAtom(setLinkOpenTargetAtom);
	const [sandboxUnavailableReason, setSandboxUnavailableReason] = useState<string | null>(null);
	const [notificationsEnabled, setNotificationsEnabled] = useState(true);
	const [notificationPreferences, setNotificationPreferences] = useState(DEFAULT_NOTIFICATION_PREFERENCES);
	const [notificationSoundPlayback, setNotificationSoundPlayback] = useState<NotificationSoundPlaybackView | null>(
		null,
	);
	const [availableTerminalShells, setAvailableTerminalShells] = useState<readonly AvailableTerminalShell[]>([]);
	const [configuredTerminalShell, setConfiguredTerminalShell] = useState<TerminalShellId | undefined>(undefined);

	useEffect(() => {
		let active = true;
		void window.tengen.config.get().then((config) => {
			if (!active) return;
			setNotificationsEnabled(config.notificationsEnabled !== false);
			setNotificationPreferences(config.notificationPreferences);
			setConfiguredTerminalShell(isTerminalShellId(config.terminalShell) ? config.terminalShell : undefined);
			const mode = config.defaultExecutionMode ?? "full-access";
			setExecutionMode(mode);
			localStorage.setItem("tengen-session-execution-mode", mode);
			const capability = config.sandbox ?? config.linuxSandbox;
			if (capability?.status === "unavailable") {
				const reason = capability.reason ?? "unknown_error";
				const platform = "platform" in capability ? capability.platform : "linux";
				setSandboxUnavailableReason(t("sandboxUnavailable", { platform, reason }));
				return;
			}
			setSandboxUnavailableReason(null);
		});
		const loadShells = window.tengen?.terminal?.availableShells;
		if (loadShells) {
			void loadShells()
				.then((shells) => {
					if (active) setAvailableTerminalShells(shells);
				})
				.catch((error: unknown) => {
					console.error("[GeneralSettings] failed to detect terminal shells:", error);
				});
		}
		return () => {
			active = false;
		};
	}, [setExecutionMode, t]);

	const selectWorkspace = useCallback(async () => {
		const selected = await window.tengen.dialog.selectFolder();
		if (!selected) return;
		setWorkspacePath(selected);
		localStorage.setItem("tengen-workspace-path", selected);
		await window.tengen.config.set({ workspacePath: selected });
		recordSettingsUsage({ tab: "general", action: "selected", target: "workspace" });
	}, [setWorkspacePath]);

	const resetWorkspace = useCallback(async () => {
		const defaultPath = "~/.tengen/workspace";
		setWorkspacePath(defaultPath);
		localStorage.setItem("tengen-workspace-path", defaultPath);
		await window.tengen.config.set({ workspacePath: defaultPath });
		recordSettingsUsage({ tab: "general", action: "reset", target: "workspace" });
	}, [setWorkspacePath]);

	const toggleNotifications = useCallback((checked: boolean) => {
		setNotificationsEnabled(checked);
		void window.tengen.config.set({ notificationsEnabled: checked });
		recordSettingsUsage({ tab: "general", action: checked ? "enabled" : "disabled", target: "notifications" });
	}, []);

	const updateNotificationPreferences = useCallback(
		(update: (current: DesktopNotificationPreferences) => DesktopNotificationPreferences) => {
			setNotificationPreferences((current) => {
				const next = update(current);
				void window.tengen.config.set({ notificationPreferences: next });
				return next;
			});
		},
		[],
	);

	const changeNotificationEvent = useCallback(
		(
			event: NotificationEventType,
			update: (
				current: DesktopNotificationPreferences["events"][NotificationEventType],
			) => DesktopNotificationPreferences["events"][NotificationEventType],
		) =>
			updateNotificationPreferences((current) => ({
				...current,
				events: { ...current.events, [event]: update(current.events[event]) },
			})),
		[updateNotificationPreferences],
	);

	const changeExecutionMode = useCallback(
		async (mode: string) => {
			const nextMode = mode as SessionExecutionMode;
			if (nextMode === executionMode) return;
			if (nextMode === "sandbox" && sandboxUnavailableReason) return;
			const previousMode = executionMode;
			setExecutionMode(nextMode);
			localStorage.setItem("tengen-session-execution-mode", nextMode);
			try {
				await window.tengen.config.set({ defaultExecutionMode: nextMode });
				recordSettingsUsage({ tab: "general", action: "changed", target: "execution-mode", value: nextMode });
			} catch (error) {
				setExecutionMode(previousMode);
				localStorage.setItem("tengen-session-execution-mode", previousMode);
				console.error("[GeneralSettings] failed to switch execution mode:", error);
			}
		},
		[executionMode, sandboxUnavailableReason, setExecutionMode],
	);

	const changeLinkOpenTarget = useCallback(
		(target: LinkOpenTarget) => {
			if (target === linkOpenTarget) return;
			setLinkOpenTarget(target);
			void window.tengen.config.set({ linkOpenTarget: target }).catch((error: unknown) => {
				console.error("[GeneralSettings] failed to save link open target:", error);
			});
			recordSettingsUsage({ tab: "general", action: "changed", target: "link-open-target", value: target });
		},
		[linkOpenTarget, setLinkOpenTarget],
	);

	const terminalShell: TerminalShellId | "" = useMemo(() => {
		if (configuredTerminalShell && availableTerminalShells.some((shell) => shell.id === configuredTerminalShell)) {
			return configuredTerminalShell;
		}
		return availableTerminalShells[0]?.id ?? "";
	}, [availableTerminalShells, configuredTerminalShell]);

	const terminalShellOptions = useMemo<readonly GeneralSettingsTerminalShellOption[]>(
		() =>
			availableTerminalShells.map((shell) => ({
				value: shell.id,
				label: t(`terminalShellNames.${shell.id}`),
				title: shell.path,
			})),
		[availableTerminalShells, t],
	);

	const changeTerminalShell = useCallback(
		async (value: string) => {
			if (!isTerminalShellId(value)) return;
			if (value === terminalShell && configuredTerminalShell === value) return;
			const previous = configuredTerminalShell;
			setConfiguredTerminalShell(value);
			try {
				await window.tengen.config.set({ terminalShell: value });
				recordSettingsUsage({ tab: "general", action: "changed", target: "terminal-shell", value });
			} catch (error) {
				setConfiguredTerminalShell(previous);
				console.error("[GeneralSettings] failed to save terminal shell:", error);
			}
		},
		[configuredTerminalShell, terminalShell],
	);

	const startAppGuide = useCallback(() => {
		openSetupWizard();
		recordSettingsUsage({ tab: "general", action: "selected", target: "setup-guide" });
	}, []);

	const labels = useMemo<GeneralSettingsLabels>(
		() => ({
			fullAccess: t("fullAccess"),
			linkOpenTarget: t("linkOpenTarget"),
			linkOpenTargetDescription: t("linkOpenTargetDescription"),
			linkOpenTargetBuiltin: t("linkOpenTargetBuiltin"),
			linkOpenTargetSystem: t("linkOpenTargetSystem"),
			reset: t("reset"),
			sandboxDescription: t("sandboxDescription"),
			sandboxTitle: t("sandbox.title"),
			sections: {
				basics: t(SETTINGS_SECTION["general-basics"].titleKey),
				notifications: t(SETTINGS_SECTION["general-notifications"].titleKey),
			},
			startAppGuide: t("startAppGuide"),
			startAppGuideAction: t("startAppGuideAction"),
			startAppGuideDescription: t("startAppGuideDescription"),
			systemNotifications: t("systemNotifications"),
			systemNotificationsDescription: t("systemNotificationsDescription"),
			notificationSound: t("notificationSound"),
			notificationSoundDescription: t("notificationSoundDescription"),
			notificationSystemTiming: t("notificationSystemTiming"),
			notificationSoundTiming: t("notificationSoundTiming"),
			notificationSoundVolume: t("notificationSoundVolume"),
			notificationEvents: t("notificationEvents"),
			notificationEventCompleted: t("notificationEventCompleted"),
			notificationEventFailed: t("notificationEventFailed"),
			notificationEventActionRequired: t("notificationEventActionRequired"),
			notificationSystemBanner: t("notificationSystemBanner"),
			notificationSoundPicker: t("notificationSoundPicker.title"),
			notificationSoundPickerDescription: t("notificationSoundPicker.description"),
			notificationSoundPickerClose: t("notificationSoundPicker.close"),
			notificationScopes: {
				"background-only": t("notificationScopeBackground"),
				"away-from-session": t("notificationScopeAway"),
				always: t("notificationScopeAlways"),
			},
			notificationSounds: {
				"soft-chime": t("notificationSoundSoftChime"),
				"warm-tone": t("notificationSoundWarmTone"),
				"quick-double": t("notificationSoundQuickDouble"),
				"crisp-drop": t("notificationSoundCrispDrop"),
				"falling-chime": t("notificationSoundFallingChime"),
				"crystal-bell": t("notificationSoundCrystalBell"),
				bounce: t("notificationSoundBounce"),
				"rising-triad": t("notificationSoundRisingTriad"),
			},
			notificationSoundDescriptions: {
				"soft-chime": t("notificationSoundSoftChimeDescription"),
				"warm-tone": t("notificationSoundWarmToneDescription"),
				"quick-double": t("notificationSoundQuickDoubleDescription"),
				"crisp-drop": t("notificationSoundCrispDropDescription"),
				"falling-chime": t("notificationSoundFallingChimeDescription"),
				"crystal-bell": t("notificationSoundCrystalBellDescription"),
				bounce: t("notificationSoundBounceDescription"),
				"rising-triad": t("notificationSoundRisingTriadDescription"),
			},
			title: t("general"),
			terminalShell: t("terminalShell"),
			terminalShellDescription: t("terminalShellDescription"),
			useSandbox: t("useSandbox"),
			workspaceDescription: t("workspaceDescription"),
			workspaceTitle: t("workspace.title"),
		}),
		[t],
	);

	return {
		actions: {
			changeExecutionMode,
			changeLinkOpenTarget,
			changeTerminalShell,
			resetWorkspace,
			selectWorkspace,
			startAppGuide,
			toggleNotifications,
			toggleSound: (enabled) => updateNotificationPreferences((current) => ({ ...current, soundEnabled: enabled })),
			changeNotificationSystemScope: (scope) =>
				updateNotificationPreferences((current) => ({ ...current, systemScope: scope })),
			changeNotificationSoundScope: (scope) =>
				updateNotificationPreferences((current) => ({ ...current, soundScope: scope })),
			changeNotificationSoundVolume: (soundVolume) =>
				updateNotificationPreferences((current) => ({ ...current, soundVolume })),
			changeNotificationEventSystem: (event, systemEnabled) =>
				changeNotificationEvent(event, (current) => ({ ...current, systemEnabled })),
			changeNotificationSound: (soundId) => {
				const playback = { soundId, key: Date.now() };
				setNotificationSoundPlayback(playback);
				void playNotificationSound(soundId, notificationPreferences.soundVolume).then(() =>
					setNotificationSoundPlayback((current) => (current === playback ? null : current)),
				);
				updateNotificationPreferences((current) => ({
					...current,
					events: {
						completed: { ...current.events.completed, soundId },
						failed: { ...current.events.failed, soundId },
						actionRequired: { ...current.events.actionRequired, soundId },
					},
				}));
			},
		},
		executionMode,
		linkOpenTarget,
		labels,
		notificationsEnabled,
		notificationPreferences,
		notificationSoundId: notificationPreferences.events.completed.soundId ?? DEFAULT_NOTIFICATION_SOUND_ID,
		notificationSoundPlayback,
		sandboxUnavailableReason,
		terminalShell,
		terminalShellOptions,
		workspacePath,
	};
}
