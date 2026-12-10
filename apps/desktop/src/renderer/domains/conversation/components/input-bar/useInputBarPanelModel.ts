import { useCallback, useEffect, useRef, useState } from "react";
import { useOpenActivityTab } from "../../hooks/useOpenActivityTab";

export interface InputBarPanelOptions {
	/** 当前会话是否存在排队消息；非空时默认展开队列抽屉，直到用户手动折叠。 */
	readonly hasQueueItems?: boolean;
}

/** 输入栏抽屉和活动面板的组合状态。 */
export function useInputBarPanelModel(
	activeSession: { cwd: string; runtimeId: string } | null,
	activityWorkspaceId?: string,
	options?: InputBarPanelOptions,
) {
	const hasQueueItems = options?.hasQueueItems ?? false;
	const runtimeId = activeSession?.runtimeId;
	const [drawerActiveTab, setDrawerActiveTabState] = useState<string | null>(() =>
		runtimeId && hasQueueItems ? "queue" : null,
	);
	const [queueCollapsedByUser, setQueueCollapsedByUser] = useState(false);
	const prevRuntimeIdRef = useRef<string | undefined>(runtimeId);
	const openActivityTab = useOpenActivityTab(activityWorkspaceId ?? activeSession?.cwd);

	const setDrawerActiveTab = useCallback(
		(next: string | null) => {
			setDrawerActiveTabState((prev) => {
				if (next === null && prev === "queue" && hasQueueItems) {
					setQueueCollapsedByUser(true);
				} else if (next === "queue") {
					setQueueCollapsedByUser(false);
				}
				return next;
			});
		},
		[hasQueueItems],
	);

	useEffect(() => {
		const sessionChanged = prevRuntimeIdRef.current !== runtimeId;
		prevRuntimeIdRef.current = runtimeId;

		if (!runtimeId) {
			setQueueCollapsedByUser(false);
			setDrawerActiveTabState(null);
			return;
		}

		if (sessionChanged) {
			setQueueCollapsedByUser(false);
			setDrawerActiveTabState(hasQueueItems ? "queue" : null);
			return;
		}

		if (!hasQueueItems) {
			setQueueCollapsedByUser(false);
			setDrawerActiveTabState((prev) => (prev === "queue" ? null : prev));
			return;
		}

		if (!queueCollapsedByUser) {
			setDrawerActiveTabState((prev) => (prev === null ? "queue" : prev));
		}
	}, [hasQueueItems, queueCollapsedByUser, runtimeId]);

	const openTodoPanel = useCallback(() => {
		if (!(activityWorkspaceId ?? activeSession?.cwd)) return;
		setDrawerActiveTab(null);
		openActivityTab("todo");
	}, [activityWorkspaceId, activeSession?.cwd, openActivityTab, setDrawerActiveTab]);

	return { drawerActiveTab, openTodoPanel, setDrawerActiveTab };
}
