import type { DragEvent } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type VerticalDropPosition = "before" | "after";

export interface VerticalDragItemProps {
	draggable?: boolean;
	dragging?: boolean;
	dropPosition?: VerticalDropPosition | null;
	onDragStart?: (event: DragEvent<HTMLElement>) => void;
	onDragEnd?: () => void;
	onDragOver?: (event: DragEvent<HTMLElement>) => void;
	onDrop?: (event: DragEvent<HTMLElement>) => void;
}

export interface VerticalDragContainerProps {
	onDragLeave?: (event: DragEvent<HTMLElement>) => void;
	onDragOver?: (event: DragEvent<HTMLElement>) => void;
	onDrop?: (event: DragEvent<HTMLElement>) => void;
}

export interface VerticalDragHandlers {
	onDragStart: (event: DragEvent<HTMLElement>, key: string) => void;
	onDragEnd: () => void;
	onDragOver: (event: DragEvent<HTMLElement>, key: string) => void;
	onDrop: (event: DragEvent<HTMLElement>, key: string) => void;
}

export interface VerticalDropTarget {
	key: string;
	position: VerticalDropPosition;
}

export interface UseVerticalDragSortOptions {
	/** 自定义 MIME，隔离项目、会话、导航与文件拖拽，防止串台。 */
	mime: string;
	/** 作用域标识：防止跨项目或跨区拖拽互相触发。 */
	scopeId: string;
	/** 当前可见列表顺序（仅含可作为落点的条目 key）。 */
	keys: readonly string[];
	/** 条目是否允许作为拖拽源；缺省全部允许。 */
	canDrag?: (key: string) => boolean;
	/** 是否允许将 `fromKey` 放到 `targetKey` 附近；用于强制同区内（如置顶/未置顶）排序。 */
	canDrop?: (fromKey: string, targetKey: string) => boolean;
	/** 共享滚动容器：拖到上下边缘时自动滚动，支持 Virtuoso 长列表跨屏排序。 */
	scrollParent?: HTMLElement | null;
	/** 落位回调：`beforeKey` 为 `null` 表示移到列表末尾。 */
	onMove: (fromKey: string, beforeKey: string | null) => void;
}

export interface VerticalDragSortResult {
	draggingKey: string | null;
	dropTarget: VerticalDropTarget | null;
	/** 引用恒定的分发器：配合行级 memo 使用，避免拖拽悬停时击穿整张列表的 memo。 */
	handlers: VerticalDragHandlers;
	containerProps: VerticalDragContainerProps;
	getDropPosition: (key: string) => VerticalDropPosition | null;
}

interface ActiveDragPayload {
	mime: string;
	scopeId: string;
	key: string;
}

/**
 * HTML5 DnD 在 `dragover` 阶段多数浏览器会屏蔽 `dataTransfer.getData()`，
 * 仅允许读 `types`。用模块级单槽记录当前窗口正在拖动的载荷，实现可靠的跨作用域隔离。
 */
let activeDrag: ActiveDragPayload | null = null;

const AUTO_SCROLL_EDGE_PX = 32;
const AUTO_SCROLL_MAX_SPEED = 10;

function parsePayload(raw: string): { scopeId: string; key: string } | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as { scopeId?: unknown; key?: unknown };
		if (typeof parsed.scopeId === "string" && typeof parsed.key === "string" && parsed.key.length > 0) {
			return { scopeId: parsed.scopeId, key: parsed.key };
		}
	} catch {
		return null;
	}
	return null;
}

function resolveBeforeKey(
	keys: readonly string[],
	targetKey: string,
	position: VerticalDropPosition,
): string | null | undefined {
	const index = keys.indexOf(targetKey);
	if (index < 0) return undefined;
	if (position === "before") return targetKey;
	return keys[index + 1] ?? null;
}

function wouldChangeOrder(keys: readonly string[], fromKey: string, beforeKey: string | null): boolean {
	const fromIndex = keys.indexOf(fromKey);
	if (fromIndex < 0) return false;
	const targetIndex = beforeKey === null ? keys.length : keys.indexOf(beforeKey);
	if (targetIndex < 0) return false;
	return targetIndex !== fromIndex && targetIndex !== fromIndex + 1;
}

function hasMimeType(event: DragEvent<HTMLElement>, mime: string): boolean {
	const types = event.dataTransfer?.types;
	if (!types) return false;
	return Array.from(types).includes(mime);
}

/**
 * 侧边栏纵向列表通用拖拽排序 Hook（原生 HTML5 DnD）。
 *
 * - 统一语义：落在条目上半部插到它之前，下半部插到它之后，落在容器空白处插到末尾。
 * - `handlers` 对象引用稳定，通过 ref 读取最新列表和回调，配合 `React.memo` 保证只重渲染落点变化的 1~2 行。
 */
export function useVerticalDragSort(options: UseVerticalDragSortOptions): VerticalDragSortResult {
	const [draggingKey, setDraggingKey] = useState<string | null>(null);
	const [dropTarget, setDropTarget] = useState<VerticalDropTarget | null>(null);

	const optionsRef = useRef(options);
	optionsRef.current = options;

	const autoScrollVelocityRef = useRef(0);
	const autoScrollRafRef = useRef<number | null>(null);

	const stopAutoScroll = useCallback(() => {
		autoScrollVelocityRef.current = 0;
		if (autoScrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(autoScrollRafRef.current);
		}
		autoScrollRafRef.current = null;
	}, []);

	const updateAutoScroll = useCallback(
		(clientY: number) => {
			const container = optionsRef.current.scrollParent;
			if (!container || typeof requestAnimationFrame !== "function") {
				stopAutoScroll();
				return;
			}
			const rect = container.getBoundingClientRect();
			let velocity = 0;
			if (clientY < rect.top + AUTO_SCROLL_EDGE_PX) {
				const ratio = Math.min(1, Math.max(0, (rect.top + AUTO_SCROLL_EDGE_PX - clientY) / AUTO_SCROLL_EDGE_PX));
				velocity = -Math.ceil(ratio * AUTO_SCROLL_MAX_SPEED);
			} else if (clientY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
				const ratio = Math.min(
					1,
					Math.max(0, (clientY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX),
				);
				velocity = Math.ceil(ratio * AUTO_SCROLL_MAX_SPEED);
			}
			autoScrollVelocityRef.current = velocity;
			if (velocity === 0) {
				stopAutoScroll();
				return;
			}
			if (autoScrollRafRef.current === null) {
				const step = () => {
					const scrollEl = optionsRef.current.scrollParent;
					const delta = autoScrollVelocityRef.current;
					if (!scrollEl || delta === 0) {
						autoScrollRafRef.current = null;
						return;
					}
					scrollEl.scrollTop += delta;
					autoScrollRafRef.current = requestAnimationFrame(step);
				};
				autoScrollRafRef.current = requestAnimationFrame(step);
			}
		},
		[stopAutoScroll],
	);

	useEffect(() => stopAutoScroll, [stopAutoScroll]);

	const reset = useCallback(() => {
		stopAutoScroll();
		if (activeDrag?.mime === optionsRef.current.mime && activeDrag.scopeId === optionsRef.current.scopeId) {
			activeDrag = null;
		}
		setDraggingKey(null);
		setDropTarget(null);
	}, [stopAutoScroll]);

	const readSourceKey = useCallback((event: DragEvent<HTMLElement>): string | null => {
		const { mime, scopeId } = optionsRef.current;
		if (activeDrag && activeDrag.mime === mime) {
			return activeDrag.scopeId === scopeId ? activeDrag.key : null;
		}
		if (!hasMimeType(event, mime)) return null;
		const parsed = parsePayload(event.dataTransfer?.getData(mime) ?? "");
		if (!parsed || parsed.scopeId !== scopeId) return null;
		return parsed.key;
	}, []);

	const onDragStart = useCallback((event: DragEvent<HTMLElement>, key: string) => {
		const { mime, scopeId, canDrag } = optionsRef.current;
		if (canDrag && !canDrag(key)) {
			event.preventDefault();
			return;
		}
		event.stopPropagation();
		if (event.dataTransfer) {
			event.dataTransfer.effectAllowed = "move";
			event.dataTransfer.setData(mime, JSON.stringify({ scopeId, key }));
		}
		activeDrag = { mime, scopeId, key };
		setDraggingKey(key);
		setDropTarget(null);
	}, []);

	const onDragOver = useCallback(
		(event: DragEvent<HTMLElement>, targetKey: string) => {
			const { keys, canDrop } = optionsRef.current;
			const sourceKey = readSourceKey(event);
			if (!sourceKey) return;
			if (canDrop && !canDrop(sourceKey, targetKey)) {
				setDropTarget((prev) => (prev === null ? prev : null));
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
			updateAutoScroll(event.clientY);

			const rect = event.currentTarget.getBoundingClientRect();
			const position: VerticalDropPosition =
				rect.height > 0 && event.clientY - rect.top > rect.height / 2 ? "after" : "before";
			const beforeKey = resolveBeforeKey(keys, targetKey, position);
			if (beforeKey === undefined || !wouldChangeOrder(keys, sourceKey, beforeKey)) {
				setDropTarget((prev) => (prev === null ? prev : null));
				return;
			}
			setDropTarget((prev) =>
				prev && prev.key === targetKey && prev.position === position ? prev : { key: targetKey, position },
			);
		},
		[readSourceKey, updateAutoScroll],
	);

	const onDrop = useCallback(
		(event: DragEvent<HTMLElement>, targetKey: string) => {
			const { keys, canDrop, onMove } = optionsRef.current;
			const sourceKey = readSourceKey(event);
			if (!sourceKey) return;
			if (canDrop && !canDrop(sourceKey, targetKey)) {
				reset();
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const rect = event.currentTarget.getBoundingClientRect();
			const position: VerticalDropPosition =
				rect.height > 0 && event.clientY - rect.top > rect.height / 2 ? "after" : "before";
			const beforeKey = resolveBeforeKey(keys, targetKey, position);
			reset();
			if (beforeKey === undefined || !wouldChangeOrder(keys, sourceKey, beforeKey)) return;
			onMove(sourceKey, beforeKey);
		},
		[readSourceKey, reset],
	);

	const onContainerDragOver = useCallback(
		(event: DragEvent<HTMLElement>) => {
			const { keys, canDrop } = optionsRef.current;
			const sourceKey = readSourceKey(event);
			if (!sourceKey) return;
			const lastKey = keys[keys.length - 1];
			if (!lastKey) return;
			if (canDrop && !canDrop(sourceKey, lastKey)) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
			updateAutoScroll(event.clientY);

			if (!wouldChangeOrder(keys, sourceKey, null)) {
				setDropTarget((prev) => (prev === null ? prev : null));
				return;
			}
			setDropTarget((prev) =>
				prev && prev.key === lastKey && prev.position === "after" ? prev : { key: lastKey, position: "after" },
			);
		},
		[readSourceKey, updateAutoScroll],
	);

	const onContainerDrop = useCallback(
		(event: DragEvent<HTMLElement>) => {
			const { keys, canDrop, onMove } = optionsRef.current;
			const sourceKey = readSourceKey(event);
			if (!sourceKey) return;
			const lastKey = keys[keys.length - 1];
			if (!lastKey || (canDrop && !canDrop(sourceKey, lastKey))) {
				reset();
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			reset();
			if (!wouldChangeOrder(keys, sourceKey, null)) return;
			onMove(sourceKey, null);
		},
		[readSourceKey, reset],
	);

	const onContainerDragLeave = useCallback(
		(event: DragEvent<HTMLElement>) => {
			const related = event.relatedTarget as Node | null;
			if (related && event.currentTarget.contains(related)) return;
			stopAutoScroll();
			setDropTarget(null);
		},
		[stopAutoScroll],
	);

	const handlers = useMemo<VerticalDragHandlers>(
		() => ({
			onDragStart,
			onDragEnd: reset,
			onDragOver,
			onDrop,
		}),
		[onDragOver, onDragStart, onDrop, reset],
	);

	const containerProps = useMemo<VerticalDragContainerProps>(
		() => ({
			onDragLeave: onContainerDragLeave,
			onDragOver: onContainerDragOver,
			onDrop: onContainerDrop,
		}),
		[onContainerDragLeave, onContainerDragOver, onContainerDrop],
	);

	const getDropPosition = useCallback(
		(key: string): VerticalDropPosition | null => (dropTarget?.key === key ? dropTarget.position : null),
		[dropTarget],
	);

	return {
		draggingKey,
		dropTarget,
		handlers,
		containerProps,
		getDropPosition,
	};
}
