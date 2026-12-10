import type { UpdateCheckerViewProps } from "@tengen-agent/theme-ui/overlays";
import { useAtomValue, useSetAtom } from "jotai";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { filePreviewAtom } from "../store/file-preview-atoms";
import {
	updaterCurrentNotesDialogOpenAtom,
	updaterRestartDialogOpenAtom,
	updaterStateAtom,
} from "../store/updater-atoms";

export function useUpdateCheckerModel(): UpdateCheckerViewProps {
	const { t } = useTranslation("settings");
	const state = useAtomValue(updaterStateAtom);
	const openRestartDialog = useSetAtom(updaterRestartDialogOpenAtom);
	const openCurrentNotes = useSetAtom(updaterCurrentNotesDialogOpenAtom);
	const setFilePreview = useSetAtom(filePreviewAtom);
	const [busy, setBusy] = useState(false);

	const checking = busy || state.phase === "checking";
	const { releasePageUrl } = state;

	const statusText = (() => {
		if (!state.currentVersion) return "";
		if (state.manualUpdate) return t("updaterManualUpdate", { version: state.currentVersion });
		if (state.externallyManaged) return t("updaterExternallyManaged", { version: state.currentVersion });
		if (state.phase === "checking") return t("updaterChecking");
		if (state.phase === "error") return state.error ?? "";
		if (state.phase === "idle") return t("updaterIdle", { version: state.currentVersion });
		return "";
	})();

	return useMemo(
		() => ({
			checking,
			currentVersion: state.currentVersion,
			labels: {
				check: t("updaterCheck"),
				checking: t("updaterChecking"),
				checkingBtn: t("updaterCheckingBtn"),
				currentVersion: (version) => t("updaterCurrentVersion", { version }),
				download: t("updaterDownload"),
				downloading: (progress) => t("updaterDownloading", { progress }),
				idle: (version) => t("updaterIdle", { version }),
				newVersion: (version) => t("updaterNewVersion", { version }),
				restart: t("updaterRestart"),
				viewCurrent: t("updaterViewCurrent"),
				viewMore: t("updaterViewMore"),
			},
			latestVersion: state.latestVersion,
			onCheck:
				state.currentVersion && !state.externallyManaged && !state.manualUpdate
					? () => {
							// 结果（检查中 / 已是最新 / 新版本 / 出错）都在更新对话框里展示。
							openRestartDialog(true);
							setBusy(true);
							void window.tengen.updater.check().finally(() => setBusy(false));
						}
					: undefined,
			onViewCurrent: () => openCurrentNotes(true),
			releasePageAction:
				state.manualUpdate && releasePageUrl
					? {
							label: t("updaterViewReleases"),
							onClick: () => void window.tengen.shell.openExternal(releasePageUrl),
						}
					: undefined,
			onPrimary: () => {
				if (state.phase === "available") {
					void window.tengen.updater.download();
					return;
				}
				if (state.phase === "ready") {
					openRestartDialog(true);
				}
			},
			onViewMore: () => {
				if (!state.releaseNote) return;
				const blob = new Blob([state.releaseNote], { type: "text/markdown" });
				const url = URL.createObjectURL(blob);
				const versionName = state.latestVersion ? `v${state.latestVersion}` : "update";
				setFilePreview({
					name: `${versionName}_changelog.md`,
					url,
				});
			},
			phase: state.phase,
			progress: state.progress,
			releaseNote: state.releaseNote,
			statusText,
		}),
		[checking, openCurrentNotes, openRestartDialog, releasePageUrl, setFilePreview, state, statusText, t],
	);
}
