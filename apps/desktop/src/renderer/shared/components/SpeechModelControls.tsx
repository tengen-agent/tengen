import type { SpeechModelState } from "@preload/api";
import { useTranslation } from "react-i18next";
import {
	DownloadablePackControls,
	type DownloadablePackLabels,
	formatPackSize,
	packProgressPercent,
} from "./DownloadablePackControls";

/** 以 MiB 显示模型体积，与发布说明中的「约 160 MiB」口径一致。 */
export const formatSpeechModelSize = formatPackSize;

export function speechModelProgressPercent(state: SpeechModelState): number {
	return packProgressPercent(state);
}

export interface SpeechModelControlsProps {
	readonly state: SpeechModelState;
	readonly onInstall: () => void;
	readonly onCancel: () => void;
	/** 仅在允许移除已安装模型的位置（设置页）提供。 */
	readonly onRemove?: () => void;
}

/** 离线语音模型的安装状态与操作，文案来自 `chat:speechModel.*`。 */
export function SpeechModelControls({ state, onInstall, onCancel, onRemove }: SpeechModelControlsProps): JSX.Element {
	const { t } = useTranslation("chat");
	const labels: DownloadablePackLabels = {
		downloading: (downloaded, total) => t("speechModel.states.downloading", { downloaded, total }),
		ready: t("speechModel.states.ready"),
		failed: t("speechModel.states.failed"),
		notInstalled: t("speechModel.states.notInstalled"),
		damaged: t("speechModel.states.damaged"),
		unsupported: t("inputBar.speech.errors.unsupported"),
		errors: {
			network: t("speechModel.errors.network"),
			timeout: t("speechModel.errors.timeout"),
			integrity: t("speechModel.errors.integrity"),
			storage: t("speechModel.errors.storage"),
		},
		download: t("speechModel.actions.download"),
		redownload: t("speechModel.actions.redownload"),
		cancel: t("speechModel.actions.cancel"),
		retry: t("speechModel.actions.retry"),
		remove: t("speechModel.actions.remove"),
		progress: t("speechModel.progressLabel"),
	};
	return (
		<DownloadablePackControls
			state={state}
			labels={labels}
			onInstall={onInstall}
			onCancel={onCancel}
			onRemove={onRemove}
		/>
	);
}
