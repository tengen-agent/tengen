import type { UpdaterPhase } from "@preload/api";
import { updaterCurrentNotesDialogOpenAtom, updaterRestartDialogOpenAtom, updaterStateAtom } from "@shared/store/atoms";
import { useAtomValue, useStore } from "jotai";
import { useCallback } from "react";

/** 只有空闲或上次检查出错时才需要重新向主进程发起检查，避免打断检查中/下载中/已就绪状态。 */
export function shouldStartUpdateCheck(phase: UpdaterPhase): boolean {
	return phase === "idle" || phase === "error";
}

export interface TriggerUpdateCheckModel {
	/** 当前构建是否允许检查更新（非外部包管理器托管，且手动更新模式配有发布页）。 */
	readonly canCheckUpdates: boolean;
	/** 打开检查更新浮窗并在需要时发起检查；不进入设置页。 */
	readonly triggerUpdateCheck: () => void;
}

/**
 * 统一的「检查更新」触发逻辑，供左上角品牌菜单、关于弹窗和 macOS 应用菜单复用。
 * - 正常应用内更新：直接弹出全局更新浮窗（UpdateRestartDialog），处于 idle/error 时顺带发起检查。
 * - 手动更新构建：打开构建时配置的发布页。
 * - 外部渠道托管构建：不发起检查。
 */
export function useTriggerUpdateCheck(): TriggerUpdateCheckModel {
	const store = useStore();
	const state = useAtomValue(updaterStateAtom);

	const canCheckUpdates = !state.externallyManaged && (!state.manualUpdate || Boolean(state.releasePageUrl));

	const triggerUpdateCheck = useCallback(() => {
		const current = store.get(updaterStateAtom);
		if (current.externallyManaged) return;
		if (current.manualUpdate) {
			if (current.releasePageUrl) {
				void window.tengen.shell.openExternal(current.releasePageUrl);
			}
			return;
		}
		store.set(updaterCurrentNotesDialogOpenAtom, false);
		store.set(updaterRestartDialogOpenAtom, true);
		if (shouldStartUpdateCheck(current.phase)) {
			void window.tengen.updater.check();
		}
	}, [store]);

	return {
		canCheckUpdates,
		triggerUpdateCheck,
	};
}
