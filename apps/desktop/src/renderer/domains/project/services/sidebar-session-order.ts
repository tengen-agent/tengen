import type { PinnedSessionPaths, SessionInfo, SidebarSessionSort } from "@shared/store/atoms";

export interface SidebarSessionOrder<T extends SessionInfo = SessionInfo> {
	sort: SidebarSessionSort;
	/** 运行中或等用户处理的会话；按回复时间排序时排在其余未置顶会话之前。 */
	activePaths: ReadonlySet<string>;
	/** 手动排序模式下的稳定键顺序；不在表里的新会话排在未置顶区最前（按 modifiedAt 降序）。 */
	manualOrder?: readonly string[];
	/** 将会话映射到手动排序的稳定键（如普通会话、团队会话、自动化组）；缺省用 `session.path`。 */
	keyOf?: (session: T) => string;
}

export const DEFAULT_SIDEBAR_SESSION_ORDER: SidebarSessionOrder = { sort: "updated", activePaths: new Set() };

/** 每点一次「展开更多」追加显示的条数。 */
export const SIDEBAR_SESSION_EXPAND_STEP = 10;
/** 项目内会话在侧栏最多铺开的条数；超过后改为打开「管理会话」查看全部，避免侧栏被单个项目撑满。 */
export const SIDEBAR_SESSION_MAX_VISIBLE = 30;

export interface SidebarSessionWindow<T extends SessionInfo = SessionInfo> {
	/** 收起态默认显示条数；置顶会话再多也全部显示。 */
	defaultVisibleCount: number;
	/** 用户通过「展开更多」追加的条数，0 表示收起态。 */
	extraVisibleCount: number;
	/** 展开的上限（置顶超出时以置顶数为准）；缺省不设上限。 */
	maxVisibleCount?: number;
	/** 当前打开的会话；落在隐藏区时单独补到可见区末尾，而不是撑开整组。 */
	isRevealed?: (session: T) => boolean;
}

export interface SidebarSessionOrdering<T extends SessionInfo = SessionInfo> {
	all: T[];
	/** 收起态之外还有会话（与当前是否展开无关）。 */
	hasMore: boolean;
	hiddenCount: number;
	visible: T[];
	/** 因当前打开而补到可见区末尾的会话；它不在连续窗口内。 */
	revealed?: T;
	/** 仍有隐藏会话且未到上限，可以继续分批展开。 */
	canExpandMore: boolean;
	/** 已比收起态多显示了会话，可以收起。 */
	canCollapse: boolean;
}

/** 将 `fromKey` 移动到 `beforeKey` 之前（`null` 表示移到末尾）；位置无变化时返回 `null`。 */
export function moveKeyBefore(keys: readonly string[], fromKey: string, beforeKey: string | null): string[] | null {
	const fromIndex = keys.indexOf(fromKey);
	if (fromIndex < 0) return null;
	const targetIndex = beforeKey === null ? keys.length : keys.indexOf(beforeKey);
	if (targetIndex < 0) return null;
	if (targetIndex === fromIndex || targetIndex === fromIndex + 1) return null;

	const next = [...keys];
	const [moved] = next.splice(fromIndex, 1);
	if (moved === undefined) return null;
	next.splice(targetIndex > fromIndex ? targetIndex - 1 : targetIndex, 0, moved);
	return next;
}

export function orderSidebarSessions<T extends SessionInfo>(
	sessions: readonly T[],
	pinnedPaths: PinnedSessionPaths,
	order: SidebarSessionOrder<T> = DEFAULT_SIDEBAR_SESSION_ORDER,
): T[] {
	const manualIndex =
		order.sort === "manual" && order.manualOrder && order.manualOrder.length > 0
			? new Map(order.manualOrder.map((key, index) => [key, index]))
			: undefined;
	const keyOf = order.keyOf ?? ((session: T) => session.path);

	return [...sessions].sort((left, right) => {
		const leftPinnedAt = pinnedPaths.get(left.path);
		const rightPinnedAt = pinnedPaths.get(right.path);
		if (leftPinnedAt !== undefined || rightPinnedAt !== undefined) {
			if (leftPinnedAt === undefined) return 1;
			if (rightPinnedAt === undefined) return -1;
			if (leftPinnedAt !== rightPinnedAt) return rightPinnedAt - leftPinnedAt;
		}
		if (order.sort === "created") return createdTime(right) - createdTime(left);
		if (order.sort === "manual") {
			if (manualIndex) {
				const leftIdx = manualIndex.get(keyOf(left));
				const rightIdx = manualIndex.get(keyOf(right));
				if (leftIdx !== undefined && rightIdx !== undefined && leftIdx !== rightIdx) {
					return leftIdx - rightIdx;
				}
				// 未入表的新建会话排在未置顶区最前，确保刚发出的对话立即可见。
				if (leftIdx === undefined && rightIdx !== undefined) return -1;
				if (leftIdx !== undefined && rightIdx === undefined) return 1;
			}
			return right.modifiedAt - left.modifiedAt;
		}
		const leftActive = order.activePaths.has(left.path);
		if (leftActive !== order.activePaths.has(right.path)) return leftActive ? -1 : 1;
		return right.modifiedAt - left.modifiedAt;
	});
}

export function buildSidebarSessionOrdering<T extends SessionInfo>(
	sessions: readonly T[],
	pinnedPaths: PinnedSessionPaths,
	viewWindow: SidebarSessionWindow<T>,
	order: SidebarSessionOrder<T> = DEFAULT_SIDEBAR_SESSION_ORDER,
): SidebarSessionOrdering<T> {
	const all = orderSidebarSessions(sessions, pinnedPaths, order);
	const pinnedCount = all.findIndex((session) => !pinnedPaths.has(session.path));
	const minimumVisible = pinnedCount === -1 ? all.length : pinnedCount;
	const collapsedCount = Math.max(viewWindow.defaultVisibleCount, minimumVisible);
	const maxVisibleCount = Math.max(collapsedCount, viewWindow.maxVisibleCount ?? Number.POSITIVE_INFINITY);
	const limit = Math.min(collapsedCount + Math.max(0, viewWindow.extraVisibleCount), maxVisibleCount);
	const windowed = all.slice(0, limit);
	const revealed = viewWindow.isRevealed ? all.slice(limit).find(viewWindow.isRevealed) : undefined;
	const visible = revealed ? [...windowed, revealed] : windowed;
	const hiddenCount = Math.max(0, all.length - visible.length);
	return {
		all,
		hasMore: all.length > collapsedCount,
		hiddenCount,
		visible,
		revealed,
		canExpandMore: hiddenCount > 0 && limit < maxVisibleCount,
		canCollapse: windowed.length > collapsedCount,
	};
}

/** 宿主乐观插入的条目、Agent Team 会话和头部损坏的历史文件没有创建时间，按最后活动时间近似。 */
function createdTime(session: SessionInfo): number {
	return session.createdAt ?? session.modifiedAt;
}
