import { useTriggerUpdateCheck } from "@shared/hooks/useTriggerUpdateCheck";
import { aboutDialogOpenAtom } from "@shared/store/atoms";
import { useSetAtom } from "jotai";
import { useEffect } from "react";

/**
 * 订阅 macOS 系统应用菜单动作（关于 / 检查更新），
 * 挂在常驻的 RootLayout，直接拉起对应全局浮窗而不进入设置页。
 */
export function useAppMenuActions(): void {
	const setAboutDialogOpen = useSetAtom(aboutDialogOpenAtom);
	const { triggerUpdateCheck } = useTriggerUpdateCheck();

	useEffect(() => {
		const unsubscribe = window.tengen?.appLifecycle?.onMenuAction?.((action) => {
			if (action === "about") {
				setAboutDialogOpen(true);
				return;
			}
			if (action === "check-updates") {
				triggerUpdateCheck();
			}
		});
		return () => {
			unsubscribe?.();
		};
	}, [setAboutDialogOpen, triggerUpdateCheck]);
}
