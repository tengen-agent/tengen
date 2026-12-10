import { useImOnline } from "@shared/hooks/useImOnline";
import { openSettingsModal, settingsModalAtom } from "@shared/store/atoms";
import { useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import type { SettingsMenuModel } from "./types";

export function useSettingsMenuModel(): SettingsMenuModel {
	const { t: tProject } = useTranslation("project");
	const settingsModal = useAtomValue(settingsModalAtom);
	const clawOnline = useImOnline();

	return {
		active: settingsModal.open,
		clawOnline,
		clawTitle: tProject("sidebar.clawConnected"),
		actions: {
			openSettings: () => {
				openSettingsModal({ tab: "general" });
			},
		},
	};
}
