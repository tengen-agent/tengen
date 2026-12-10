import { useLayoutEffect, useSyncExternalStore } from "react";

const occlusionOwners = new Set<symbol>();
const occlusionListeners = new Set<() => void>();

function notify(): void {
	for (const listener of occlusionListeners) listener();
}

function subscribe(listener: () => void): () => void {
	occlusionListeners.add(listener);
	return () => {
		occlusionListeners.delete(listener);
	};
}

export function getBrowserOcclusionCount(): number {
	return occlusionOwners.size;
}

export function acquireBrowserOcclusion(): () => void {
	const token = Symbol("browser-occlusion");
	occlusionOwners.add(token);
	notify();
	return () => {
		if (occlusionOwners.delete(token)) notify();
	};
}

/**
 * 声明当前组件存在需要覆盖在内置浏览器原生 WebContentsView 上方的浮层。
 * 使用引用计数，确保同时存在多个浮层时关闭其中一个不会提前露出底层原生视图。
 */
export function useBrowserOcclusion(active = true): void {
	useLayoutEffect(() => {
		if (!active) return;
		return acquireBrowserOcclusion();
	}, [active]);
}

export function useBrowserOcclusionCount(): number {
	return useSyncExternalStore(subscribe, getBrowserOcclusionCount, () => 0);
}

const MODAL_OVERLAY_SELECTOR = [
	'[data-slot="dialog-overlay"][data-state="open"]',
	'[data-slot="dialog-content"][data-state="open"]',
	'[data-slot="drawer-content"][data-state="open"]',
	'[role="dialog"]:not([aria-hidden="true"])',
	'[role="alertdialog"]:not([aria-hidden="true"])',
].join(",");

const POPOVER_OVERLAY_SELECTOR = [
	"[data-radix-popper-content-wrapper]",
	'[data-slot="popover-content"][data-state="open"]',
	'[data-slot="dropdown-menu-content"][data-state="open"]',
	'[role="menu"]:not([aria-hidden="true"])',
].join(",");

export interface SimpleRect {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export function rectsIntersect(a: SimpleRect, b: SimpleRect): boolean {
	return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * 自动检测页面中是否存在与浏览器视口相交的模态框/弹出菜单/抽屉。
 * 原生 WebContentsView 合成层级高于所有 DOM/top-layer，检测命中后由浏览器连接层
 * 自动切换为冻结帧底图并 park 原生视图，杜绝菜单和弹窗被网页遮挡。
 */
export function hasIntersectingDomOverlay(viewport: HTMLElement | null): boolean {
	if (typeof document === "undefined" || !viewport) return false;
	const viewportRect = viewport.getBoundingClientRect();
	if (viewportRect.width <= 0 || viewportRect.height <= 0) return false;

	const modals = document.querySelectorAll<HTMLElement>(MODAL_OVERLAY_SELECTOR);
	for (const el of modals) {
		if (viewport.contains(el)) continue;
		const style = getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
		const rect = el.getBoundingClientRect();
		if (rect.width > 0 && rect.height > 0) return true;
	}

	const popovers = document.querySelectorAll<HTMLElement>(POPOVER_OVERLAY_SELECTOR);
	for (const el of popovers) {
		if (viewport.contains(el)) continue;
		const style = getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
		const rect = el.getBoundingClientRect();
		if (rect.width > 0 && rect.height > 0 && rectsIntersect(viewportRect, rect)) return true;
	}

	return false;
}
