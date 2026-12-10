import {
	runningSessionPathsAtom,
	type SessionInfo,
	sidebarSessionManualOrderAtom,
	sidebarSessionViewAtom,
} from "@shared/store/atoms";
import { pendingInteractionPathsAtom } from "@shared/store/pending-interactions-atoms";
import { useAtomValue } from "jotai";
import { useMemo } from "react";
import type { SidebarSessionOrder } from "../services/sidebar-session-order";

/** 侧栏各会话列表共用的排序依据：用户选择的排序方式 + 活跃态（仅回复时间模式）+ 手动顺序表。 */
export function useSidebarSessionOrder<T extends SessionInfo = SessionInfo>(
	scopeKey?: string,
	keyOf?: (session: T) => string,
): SidebarSessionOrder<T> {
	const { sort } = useAtomValue(sidebarSessionViewAtom);
	const runningPaths = useAtomValue(runningSessionPathsAtom);
	const waitingPaths = useAtomValue(pendingInteractionPathsAtom);
	const manualOrders = useAtomValue(sidebarSessionManualOrderAtom);
	const manualOrder = sort === "manual" && scopeKey ? manualOrders[scopeKey] : undefined;
	return useMemo(
		() => ({
			sort,
			// 按创建时间或手动排序时活跃状态不参与排序，避免每次开始/结束运行都让列表跳动。
			activePaths: sort === "updated" ? new Set([...runningPaths, ...waitingPaths.keys()]) : new Set<string>(),
			manualOrder,
			keyOf,
		}),
		[keyOf, manualOrder, runningPaths, sort, waitingPaths],
	);
}
