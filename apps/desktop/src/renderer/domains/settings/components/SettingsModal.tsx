import { Button } from "@shared/components/ui/button";
import { getEffectiveShortcut, loadShortcutBindings } from "@shared/lib/shortcuts";
import { useShortcutScope } from "@shared/shortcuts";
import {
	aboutDialogOpenAtom,
	closeSettingsModal,
	confirmDialogAtom,
	diagnosticsExportDialogOpenAtom,
	filePreviewAtom,
	settingsModalAtom,
	updaterCurrentNotesDialogOpenAtom,
	updaterRestartDialogOpenAtom,
} from "@shared/store/atoms";
import { cn, OVERLAY_BACKDROP_CLASS, PANEL_SHADOW_CLASS } from "@tengen-agent/ui/utils";
import { getDefaultStore, useAtomValue } from "jotai";
import { AnimatePresence, motion } from "motion/react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { loadSettingsPage } from "../../../route-page-loaders";

const LazySettingsPage = lazy(loadSettingsPage);

/**
 * 判断当前是否已有更高层级的浮层打开（设置内的二级 Radix Dialog/Drawer/Select/Popover，
 * 或全局 ConfirmDialog / 版本更新弹窗 / 导出诊断包弹窗 / 文件预览灯箱）。
 * 存在时外层设置弹窗必须让渡 Escape、设置开关快捷键与遮罩点击，避免级联误关。
 */
export function hasHigherOverlayOpen(): boolean {
	const store = getDefaultStore();
	if (
		store.get(confirmDialogAtom) !== null ||
		store.get(aboutDialogOpenAtom) ||
		store.get(updaterRestartDialogOpenAtom) ||
		store.get(updaterCurrentNotesDialogOpenAtom) ||
		store.get(diagnosticsExportDialogOpenAtom) ||
		store.get(filePreviewAtom) !== null
	) {
		return true;
	}
	if (typeof document === "undefined") return false;
	return Boolean(
		document.querySelector(
			'[data-slot="dialog-content"], [data-slot="drawer-content"], [data-radix-popper-content-wrapper], [data-shortcut-recording="true"]',
		),
	);
}

/**
 * 全局设置模态弹窗：
 * - Portal 至 `document.body` 并位于 `z-[45]`：盖住主会话与侧边栏，同时天然低于设置内二级
 *   Radix Dialog/Drawer/Select（`z-50`）以及全局 ConfirmDialog（`z-[100]`）与 Toaster。
 * - 不使用 Radix `modal={true}`，避免向 `body` 写入 `pointer-events: none` / `inert` 干扰同级全局浮层。
 * - 关闭时通过 `AnimatePresence` 卸载设置内容子树，不常驻内存。
 */
export function SettingsModal(): JSX.Element {
	const { t } = useTranslation("settings");
	const { t: tCommon } = useTranslation("common");
	const modal = useAtomValue(settingsModalAtom);
	const open = modal.open;
	const backdropRef = useRef<HTMLDivElement>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const [toggleShortcut, setToggleShortcut] = useState<string>(() => getEffectiveShortcut("open-settings", {}));

	useEffect(() => {
		let cancelled = false;
		void loadShortcutBindings().then((bindings) => {
			if (!cancelled) setToggleShortcut(getEffectiveShortcut("open-settings", bindings));
		});
		const unsubscribe = window.tengen?.config?.onShortcutsChanged?.((event) => {
			setToggleShortcut(getEffectiveShortcut("open-settings", event.bindings ?? {}));
		});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, []);

	// 打开时记住原焦点并将焦点移入弹窗；关闭时归还原触发元素。
	useEffect(() => {
		if (!open) return;
		const active = document.activeElement;
		previousFocusRef.current = active instanceof HTMLElement ? active : null;
		const frame = requestAnimationFrame(() => {
			dialogRef.current?.focus();
		});
		return () => {
			cancelAnimationFrame(frame);
			const target = previousFocusRef.current;
			previousFocusRef.current = null;
			if (target?.isConnected) {
				target.focus();
			}
		};
	}, [open]);

	const handleClose = useCallback(() => {
		if (hasHigherOverlayOpen()) return;
		closeSettingsModal();
	}, []);

	const handleShortcutClose = useCallback((event: KeyboardEvent) => {
		// 存在更高浮层（二级 Radix Dialog/Drawer/Select/Popover、ConfirmDialog 或快捷键录制）时，
		// 必须完全放行键盘事件（不 preventDefault/stopPropagation），让内层组件正常消费 Escape。
		if (hasHigherOverlayOpen()) return;
		event.preventDefault();
		event.stopPropagation();
		closeSettingsModal();
	}, []);

	const shortcutBindings = useMemo(() => {
		const list: Array<{
			key: string;
			run: (event: KeyboardEvent) => void;
			when?: "always";
			preventDefault?: boolean;
			stopPropagation?: boolean;
		}> = [
			{
				key: "escape",
				run: handleShortcutClose,
				when: "always",
				preventDefault: false,
				stopPropagation: false,
			},
		];
		if (toggleShortcut) {
			list.push({
				key: toggleShortcut,
				run: handleShortcutClose,
				when: "always",
				preventDefault: false,
				stopPropagation: false,
			});
		}
		return list;
	}, [handleShortcutClose, toggleShortcut]);

	useShortcutScope({
		id: "modal:settings",
		kind: "modal",
		active: open,
		exclusive: true,
		bindings: shortcutBindings,
	});

	if (typeof document === "undefined") {
		return <></>;
	}

	return createPortal(
		<AnimatePresence>
			{open && (
				<motion.div
					ref={backdropRef}
					data-slot="settings-modal-backdrop"
					initial={{ opacity: 0 }}
					animate={{ opacity: 1 }}
					exit={{ opacity: 0 }}
					transition={{ duration: 0.16 }}
					className={cn(
						"no-drag pointer-events-auto fixed inset-0 z-[45] flex items-center justify-center p-2 min-[760px]:p-6",
						OVERLAY_BACKDROP_CLASS,
					)}
					onMouseDown={(event) => {
						if (event.target === backdropRef.current) {
							handleClose();
						}
					}}
				>
					<motion.div
						ref={dialogRef}
						role="dialog"
						aria-modal="true"
						aria-label={t("title")}
						tabIndex={-1}
						data-slot="settings-modal-content"
						initial={{ opacity: 0, scale: 0.98 }}
						animate={{ opacity: 1, scale: 1 }}
						exit={{ opacity: 0, scale: 0.98 }}
						transition={{ duration: 0.16, ease: [0.25, 0.1, 0.25, 1] }}
						className={cn(
							"relative flex h-[calc(100vh-16px)] w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-border/60 bg-background text-foreground outline-none min-[760px]:h-[min(760px,calc(100vh-48px))] min-[760px]:w-[min(1040px,calc(100vw-48px))] min-[760px]:rounded-2xl",
							PANEL_SHADOW_CLASS,
						)}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							title={tCommon("actions.close")}
							aria-label={tCommon("actions.close")}
							onClick={closeSettingsModal}
							className="absolute top-3 right-3 z-20"
						>
							<span aria-hidden className="icon-[solar--close-circle-linear] h-4 w-4" />
						</Button>
						<Suspense fallback={null}>
							<LazySettingsPage />
						</Suspense>
					</motion.div>
				</motion.div>
			)}
		</AnimatePresence>,
		document.body,
	);
}
