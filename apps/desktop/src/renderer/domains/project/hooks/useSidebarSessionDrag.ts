import { reorderManualSessionsAtom, reorderPinnedSessionsAtom } from "@shared/store/atoms";
import { useVerticalDragSort, type VerticalDragSortResult } from "@tengen-agent/theme-ui/project/useVerticalDragSort";
import { useSetAtom } from "jotai";
import { useCallback, useMemo } from "react";
import { moveKeyBefore } from "../services/sidebar-session-order";

/** 侧边栏会话拖拽的自定义 MIME，与项目/导航/文件拖拽隔离。 */
export const SIDEBAR_SESSION_DRAG_MIME = "application/x-tengen-sidebar-session";

export interface DraggableSidebarSessionRow {
	readonly key: string;
	readonly path: string;
	readonly pinned: boolean;
	readonly renaming: boolean;
	readonly nested?: boolean;
}

export interface UseSidebarSessionDragOptions {
	/** 作用域标识（如 `project:<cwd>`、`default`、`claw`、`flat`），防跨列表串台并作为手动排序落盘分桶。 */
	scopeKey: string;
	/** 当前实际渲染出的会话行（含折叠态与自动化组展开子行）。 */
	rows: readonly DraggableSidebarSessionRow[];
	/** 当前作用域全部未置顶条目的稳定键顺序（作为首次手动排序与子集回填的基线）。 */
	unpinnedBaselineKeys: readonly string[];
	scrollParent: HTMLElement | null;
}

/**
 * 侧边栏会话列表拖拽排序（项目内会话与默认「对话」区共用）：
 * - 严格分区：置顶会话只在置顶区内排，未置顶会话只在未置顶区内排；
 * - 置顶重排走主进程 `sessionPins.reorder`，不切换排序模式；
 * - 未置顶重排写入 `sidebarSessionManualOrderAtom` 并自动切到「手动排序」。
 */
export function useSidebarSessionDrag({
	scopeKey,
	rows,
	unpinnedBaselineKeys,
	scrollParent,
}: UseSidebarSessionDragOptions): VerticalDragSortResult {
	const reorderPinnedSessions = useSetAtom(reorderPinnedSessionsAtom);
	const reorderManualSessions = useSetAtom(reorderManualSessionsAtom);

	const { topLevelRows, topLevelKeys, rowByKey } = useMemo(() => {
		const topLevel: DraggableSidebarSessionRow[] = [];
		const byKey = new Map<string, DraggableSidebarSessionRow>();
		for (const row of rows) {
			byKey.set(row.key, row);
			if (!row.nested) topLevel.push(row);
		}
		return {
			topLevelRows: topLevel,
			topLevelKeys: topLevel.map((row) => row.key),
			rowByKey: byKey,
		};
	}, [rows]);

	const canDrag = useCallback(
		(key: string): boolean => {
			const row = rowByKey.get(key);
			return Boolean(row && !row.nested && !row.renaming);
		},
		[rowByKey],
	);

	// 严格同区内拖动：置顶只跟置顶排，未置顶只跟未置顶排。
	const canDrop = useCallback(
		(fromKey: string, targetKey: string): boolean => {
			const from = rowByKey.get(fromKey);
			const target = rowByKey.get(targetKey);
			if (!from || !target) return false;
			if (from.nested || target.nested) return false;
			return from.pinned === target.pinned;
		},
		[rowByKey],
	);

	const onMove = useCallback(
		(fromKey: string, beforeKey: string | null) => {
			const from = rowByKey.get(fromKey);
			if (!from || from.nested) return;

			if (from.pinned) {
				const pinnedRows = topLevelRows.filter((row) => row.pinned);
				const pinnedKeys = pinnedRows.map((row) => row.key);
				const pinnedKeySet = new Set(pinnedKeys);
				// 落在最后一条置顶行的下半部时，全局 `beforeKey` 会指向首条未置顶行，在置顶区内等价于末尾（null）。
				const zoneBeforeKey = beforeKey !== null && pinnedKeySet.has(beforeKey) ? beforeKey : null;
				const nextPinnedKeys = moveKeyBefore(pinnedKeys, fromKey, zoneBeforeKey);
				if (!nextPinnedKeys) return;
				const orderedPaths = nextPinnedKeys
					.map((key) => rowByKey.get(key)?.path)
					.filter((path): path is string => Boolean(path));
				reorderPinnedSessions(orderedPaths);
				return;
			}

			const unpinnedKeys = topLevelRows.filter((row) => !row.pinned).map((row) => row.key);
			const unpinnedKeySet = new Set(unpinnedKeys);
			const zoneBeforeKey = beforeKey !== null && unpinnedKeySet.has(beforeKey) ? beforeKey : null;
			const nextUnpinnedKeys = moveKeyBefore(unpinnedKeys, fromKey, zoneBeforeKey);
			if (!nextUnpinnedKeys) return;
			reorderManualSessions({
				scopeKey,
				baselineKeys: unpinnedBaselineKeys,
				orderedSubsetKeys: nextUnpinnedKeys,
			});
		},
		[reorderManualSessions, reorderPinnedSessions, rowByKey, scopeKey, topLevelRows, unpinnedBaselineKeys],
	);

	return useVerticalDragSort({
		mime: SIDEBAR_SESSION_DRAG_MIME,
		scopeId: scopeKey,
		keys: topLevelKeys,
		canDrag,
		canDrop,
		scrollParent,
		onMove,
	});
}
