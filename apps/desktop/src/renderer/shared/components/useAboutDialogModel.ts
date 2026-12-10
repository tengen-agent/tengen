import { useTriggerUpdateCheck } from "@shared/hooks/useTriggerUpdateCheck";
import { useShortcutScope } from "@shared/shortcuts";
import { aboutDialogOpenAtom, updaterCurrentNotesDialogOpenAtom, updaterStateAtom } from "@shared/store/atoms";
import type { AboutDialogCopiedField, AboutDialogViewProps } from "@tengen-agent/theme-ui/overlays";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export const ABOUT_APP_NAME = "Tengen";
export const ABOUT_APP_ICON_SRC = "./icon.png";
export const ABOUT_REPOSITORY_URL = "https://github.com/deqiying/tengen";
export const ABOUT_REPOSITORY_DISPLAY = "deqiying/tengen";
export const ABOUT_LICENSE_NAME = "Apache-2.0";
export const ABOUT_LICENSE_URL = "https://github.com/deqiying/tengen/blob/main/LICENSE";

const COPIED_RESET_DELAY_MS = 1800;

export type AboutDialogModel = AboutDialogViewProps;

/**
 * 「关于项目」独立弹窗连接层：读取当前版本、处理复制与外链跳转、
 * 并在用户点击「版本介绍」或「检查更新」时无缝切到对应全局浮窗。
 */
export function useAboutDialogModel(): AboutDialogModel {
	const { t } = useTranslation("common");
	const [open, setOpen] = useAtom(aboutDialogOpenAtom);
	const updaterState = useAtomValue(updaterStateAtom);
	const setCurrentNotesOpen = useSetAtom(updaterCurrentNotesDialogOpenAtom);
	const { canCheckUpdates, triggerUpdateCheck } = useTriggerUpdateCheck();
	const [copiedField, setCopiedField] = useState<AboutDialogCopiedField>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearCopyState = useCallback(() => {
		if (copyTimerRef.current !== null) {
			clearTimeout(copyTimerRef.current);
			copyTimerRef.current = null;
		}
		setCopiedField(null);
	}, []);

	useEffect(() => {
		if (!open) clearCopyState();
		return clearCopyState;
	}, [clearCopyState, open]);

	const copyValue = useCallback((field: Exclude<AboutDialogCopiedField, null>, value: string) => {
		if (!value || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
		void navigator.clipboard
			.writeText(value)
			.then(() => {
				if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
				setCopiedField(field);
				copyTimerRef.current = setTimeout(() => {
					copyTimerRef.current = null;
					setCopiedField(null);
				}, COPIED_RESET_DELAY_MS);
			})
			.catch((error: unknown) => {
				console.warn("[AboutDialog] failed to write clipboard:", error);
			});
	}, []);

	const onClose = useCallback(() => {
		setOpen(false);
	}, [setOpen]);

	const onCopyVersion = useCallback(() => {
		if (!updaterState.currentVersion) return;
		copyValue("version", `v${updaterState.currentVersion}`);
	}, [copyValue, updaterState.currentVersion]);

	const onOpenRepository = useCallback(() => {
		void window.tengen.shell.openExternal(ABOUT_REPOSITORY_URL);
	}, []);

	const onCopyRepository = useCallback(() => {
		copyValue("repository", ABOUT_REPOSITORY_URL);
	}, [copyValue]);

	const onOpenLicense = useCallback(() => {
		void window.tengen.shell.openExternal(ABOUT_LICENSE_URL);
	}, []);

	const onViewReleaseNotes = useCallback(() => {
		setOpen(false);
		setCurrentNotesOpen(true);
	}, [setCurrentNotesOpen, setOpen]);

	const onCheckUpdates = useCallback(() => {
		setOpen(false);
		triggerUpdateCheck();
	}, [setOpen, triggerUpdateCheck]);

	useShortcutScope({
		id: "modal:about",
		kind: "modal",
		active: open,
		exclusive: true,
		bindings: [{ key: "escape", run: onClose }],
	});

	return {
		visible: open,
		iconSrc: ABOUT_APP_ICON_SRC,
		appName: ABOUT_APP_NAME,
		version: updaterState.currentVersion,
		repositoryLabel: ABOUT_REPOSITORY_DISPLAY,
		licenseLabel: ABOUT_LICENSE_NAME,
		copiedField,
		canCheckUpdates,
		labels: {
			title: t("aboutDialog.title"),
			tagline: t("aboutDialog.tagline"),
			close: t("aboutDialog.close"),
			copyVersion: t("aboutDialog.copyVersion"),
			copied: t("aboutDialog.copied"),
			repository: t("aboutDialog.repository"),
			copyRepository: t("aboutDialog.copyRepository"),
			license: t("aboutDialog.license"),
			viewReleaseNotes: t("aboutDialog.viewReleaseNotes"),
			checkUpdates: t("aboutDialog.checkUpdates"),
		},
		onCopyVersion,
		onOpenRepository,
		onCopyRepository,
		onOpenLicense,
		onViewReleaseNotes,
		onCheckUpdates,
		onClose,
	};
}
