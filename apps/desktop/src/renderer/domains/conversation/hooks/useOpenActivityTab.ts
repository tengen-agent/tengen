import type { ActivityTabKey } from "@shared/lib/project-profile";
import { activityPanelOpenAtom, activityPanelTabByProjectAtom, hiddenActivityTabsAtom } from "@shared/store/atoms";
import { useSetAtom, useStore } from "jotai";
import { useCallback } from "react";

/** 打开右侧活动面板并切到指定 tab；若该 tab 曾被手动隐藏，会同步恢复可见。`workspaceId` 缺省时不做任何事。 */
export function useOpenActivityTab(workspaceId: string | undefined): (tabId: ActivityTabKey) => void {
	const store = useStore();
	const setActivityPanelOpen = useSetAtom(activityPanelOpenAtom);
	const setTabByProject = useSetAtom(activityPanelTabByProjectAtom);
	return useCallback(
		(tabId) => {
			if (!workspaceId) return;
			const hiddenMap = store.get(hiddenActivityTabsAtom);
			const hidden = hiddenMap.get(workspaceId);
			if (hidden?.includes(tabId)) {
				const next = new Map(hiddenMap);
				next.set(
					workspaceId,
					hidden.filter((key) => key !== tabId),
				);
				store.set(hiddenActivityTabsAtom, next);
			}
			setActivityPanelOpen(true);
			setTabByProject((prev) => new Map(prev).set(workspaceId, tabId));
		},
		[setActivityPanelOpen, setTabByProject, store, workspaceId],
	);
}
