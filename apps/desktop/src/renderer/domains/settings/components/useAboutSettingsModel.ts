import { confirmDialogAtom, debugModeAtom, diagnosticsExportDialogOpenAtom } from "@shared/store/atoms";
import { useAtom, useSetAtom } from "jotai";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SETTINGS_SECTION } from "../registry";
import { recordSettingsUsage } from "./recordSettingsUsage";

export interface AboutSettingsLabels {
	readonly title: string;
	readonly sections: {
		readonly updates: string;
		readonly developer: string;
	};
	readonly appVersion: string;
	readonly debugMode: string;
	readonly debugModeDescription: string;
	readonly exportDiagnostics: string;
	readonly exportDiagnosticsDescription: string;
	readonly export: string;
}

export interface AboutSettingsModel {
	readonly actions: {
		readonly exportDiagnostics: () => void;
		readonly toggleDebug: (checked: boolean) => void;
	};
	readonly debugMode: boolean;
	readonly labels: AboutSettingsLabels;
}

export function useAboutSettingsModel(): AboutSettingsModel {
	const { t } = useTranslation("settings");
	const [debugMode, setDebugMode] = useAtom(debugModeAtom);
	const setConfirmDialog = useSetAtom(confirmDialogAtom);
	const setDiagnosticsExportDialogOpen = useSetAtom(diagnosticsExportDialogOpenAtom);

	const toggleDebug = useCallback(
		(checked: boolean) => {
			if (!checked) {
				setConfirmDialog({
					title: t("closeDebugTitle"),
					message: t("closeDebugMessage"),
					confirmLabel: t("closeDebugConfirm"),
					variant: "danger",
					onConfirm: () => {
						void window.tengen.debug.clearDebugDir();
						setDebugMode(false);
						localStorage.setItem("tengen-debug-mode", "false");
						void window.tengen.config.set({ debugMode: false });
						recordSettingsUsage({ tab: "about", action: "disabled", target: "debug-mode" });
					},
				});
				return;
			}
			setDebugMode(true);
			localStorage.setItem("tengen-debug-mode", "true");
			void window.tengen.config.set({ debugMode: true });
			recordSettingsUsage({ tab: "about", action: "enabled", target: "debug-mode" });
		},
		[setConfirmDialog, setDebugMode, t],
	);

	const exportDiagnostics = useCallback(() => {
		setDiagnosticsExportDialogOpen(true);
	}, [setDiagnosticsExportDialogOpen]);

	const labels = useMemo<AboutSettingsLabels>(
		() => ({
			title: t("tabAbout"),
			sections: {
				updates: t(SETTINGS_SECTION["about-updates"].titleKey),
				developer: t(SETTINGS_SECTION["about-developer"].titleKey),
			},
			appVersion: t("appVersion"),
			debugMode: t("debugMode"),
			debugModeDescription: t("debugModeDescription"),
			exportDiagnostics: t("exportDiagnostics"),
			exportDiagnosticsDescription: t("exportDiagnosticsDescription"),
			export: t("export"),
		}),
		[t],
	);

	return {
		actions: {
			exportDiagnostics,
			toggleDebug,
		},
		debugMode,
		labels,
	};
}
