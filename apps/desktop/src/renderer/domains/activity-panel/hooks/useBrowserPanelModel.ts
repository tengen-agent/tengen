import { hasIntersectingDomOverlay, rectsIntersect, useBrowserOcclusionCount } from "@shared/lib/browser-occlusion";
import { useShortcutScope } from "@shared/shortcuts";
import {
	activityPanelOpenAtom,
	activityPanelResizingAtom,
	activityPanelTabDraggingAtom,
	browserUrlByWorkspaceAtom,
	floatingActivityTabsByProjectAtom,
	getBrowserUrlForWorkspace,
	revealBrowserTabForWorkspaceAtom,
	setBrowserUrlForWorkspaceAtom,
} from "@shared/store/atoms";
import type {
	BrowserPanelAudioControl,
	BrowserPanelFrozenFrame,
	BrowserPanelLabels,
	BrowserPanelTabItem,
} from "@tengen-agent/theme-ui/activity";
import { useAtomValue, useSetAtom } from "jotai";
import {
	type FormEvent,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
	BrowserFrozenFrame,
	BrowserHostEvent,
	BrowserTabState,
	BrowserWorkspaceSnapshot,
	BuiltinBrowserApi,
} from "../../../../shared/builtin-browser";
import { useActivityTabActivation } from "../registry/activation-context";
import { useActivityWorkspace } from "../registry/context";

export interface UseBrowserPanelModelOptions {
	captureActive?: boolean;
	captureFrozenFrame?: BrowserPanelFrozenFrame | null;
}

export interface BrowserPanelModel {
	workspaceId: string;
	activeTabId: string | null;
	labels: BrowserPanelLabels;
	address: string;
	canBack: boolean;
	canForward: boolean;
	loading: boolean;
	failed: boolean;
	failedMessage?: string;
	hasPage: boolean;
	currentUrl: string;
	viewportRef: RefObject<HTMLDivElement | null>;
	addressInputRef: RefObject<HTMLInputElement | null>;
	frozenFrame: BrowserPanelFrozenFrame | null;
	tabs: readonly BrowserPanelTabItem[];
	audio: BrowserPanelAudioControl;
	onSelectTab: (tabId: string) => void;
	onCloseTab: (tabId: string) => void;
	onCreateTab: () => void;
	onAddressChange: (value: string) => void;
	onAddressFocus: () => void;
	onAddressBlur: () => void;
	onAddressSubmit: (event: FormEvent) => void;
	onBack: () => void;
	onForward: () => void;
	onStop: () => void;
	onReload: () => void;
	onOpenExternal: () => void;
	onRetry: () => void;
}

function getBrowserApi(): BuiltinBrowserApi | undefined {
	return typeof window !== "undefined" ? window.tengen?.browser : undefined;
}

function toPanelTabItem(tab: BrowserTabState): BrowserPanelTabItem {
	return {
		tabId: tab.tabId,
		title: tab.title,
		url: tab.url,
		isLoading: tab.isLoading,
		audible: tab.audible,
		audioMuted: tab.audioMuted,
		discarded: tab.discarded,
	};
}

function resolveErrorKey(
	code: string | undefined,
): "browser.localFileNotAllowed" | "browser.stopped" | "browser.failed" | undefined {
	if (!code) return undefined;
	if (code === "LOCAL_FILE_NOT_ALLOWED") return "browser.localFileNotAllowed";
	if (code === "ERR_ABORTED") return "browser.stopped";
	return "browser.failed";
}

function isCoveredByHigherFloatingTab(
	viewport: HTMLElement | null,
	floatingTabs: readonly { key: string; x: number; y: number; width: number; height: number; zIndex: number }[],
): boolean {
	if (!viewport || floatingTabs.length === 0) return false;
	const rect = viewport.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) return false;
	const selfFloating = floatingTabs.find((item) => item.key === "browser");
	const selfZ = selfFloating?.zIndex ?? -1;
	for (const tab of floatingTabs) {
		if (tab.key === "browser") continue;
		if (tab.zIndex <= selfZ) continue;
		if (
			rectsIntersect(rect, {
				left: tab.x,
				top: tab.y,
				right: tab.x + tab.width,
				bottom: tab.y + tab.height,
			})
		) {
			return true;
		}
	}
	return false;
}

export function useBrowserPanelModel(options: UseBrowserPanelModelOptions = {}): BrowserPanelModel {
	const { captureActive = false, captureFrozenFrame = null } = options;
	const { t } = useTranslation("chat");
	const workspace = useActivityWorkspace();
	const workspaceId = workspace.id;
	const isTabActive = useActivityTabActivation();
	const panelOpen = useAtomValue(activityPanelOpenAtom);
	const isPanelResizing = useAtomValue(activityPanelResizingAtom);
	const isTabDragging = useAtomValue(activityPanelTabDraggingAtom);
	const floatingTabsMap = useAtomValue(floatingActivityTabsByProjectAtom);
	const floatingTabs = useMemo(() => floatingTabsMap.get(workspaceId) ?? [], [floatingTabsMap, workspaceId]);
	const isBrowserFloating = useMemo(() => floatingTabs.some((tab) => tab.key === "browser"), [floatingTabs]);
	const urlMap = useAtomValue(browserUrlByWorkspaceAtom);
	const fallbackUrl = getBrowserUrlForWorkspace(urlMap, workspaceId) ?? "";
	const setWorkspaceUrl = useSetAtom(setBrowserUrlForWorkspaceAtom);
	const revealBrowserTab = useSetAtom(revealBrowserTabForWorkspaceAtom);
	const occlusionCount = useBrowserOcclusionCount();

	const viewportRef = useRef<HTMLDivElement | null>(null);
	const addressInputRef = useRef<HTMLInputElement | null>(null);
	const addressFocusedRef = useRef(false);
	const hydrationSeqRef = useRef(0);
	const requestSeqRef = useRef(0);
	const workspaceIdRef = useRef(workspaceId);
	workspaceIdRef.current = workspaceId;
	const fallbackUrlRef = useRef(fallbackUrl);
	fallbackUrlRef.current = fallbackUrl;

	const [tabs, setTabs] = useState<BrowserTabState[]>([]);
	const [activeTabId, setActiveTabId] = useState<string | null>(null);
	const [address, setAddress] = useState<string>(fallbackUrl);
	const [domOverlayBlocked, setDomOverlayBlocked] = useState(false);
	const [occlusionFrame, setOcclusionFrame] = useState<BrowserFrozenFrame | null>(null);
	const [optimisticLoading, setOptimisticLoading] = useState(false);
	const [optimisticError, setOptimisticError] = useState<string | undefined>(undefined);

	const activeTab = useMemo(
		() => tabs.find((tab) => tab.tabId === activeTabId) ?? tabs[0] ?? null,
		[tabs, activeTabId],
	);
	const effectiveTabId = activeTab?.tabId ?? null;
	const activeTabRef = useRef<BrowserTabState | null>(activeTab);
	activeTabRef.current = activeTab;

	const syncWorkspaceSnapshot = useCallback(
		(snapshot: BrowserWorkspaceSnapshot) => {
			if (snapshot.workspaceId !== workspaceIdRef.current) return;
			setTabs(snapshot.tabs);
			setActiveTabId(snapshot.activeTabId);
			setOptimisticLoading(false);
			setOptimisticError(undefined);
			const selected = snapshot.tabs.find((tab) => tab.tabId === snapshot.activeTabId) ?? snapshot.tabs[0] ?? null;
			setWorkspaceUrl({ workspaceId: snapshot.workspaceId, url: selected?.url || null });
			if (!addressFocusedRef.current) {
				setAddress(selected?.url ?? "");
			}
		},
		[setWorkspaceUrl],
	);

	// 切换工作空间或首次挂载时从主进程宿主水合标签列表（含 Renderer reload 恢复）。
	useEffect(() => {
		const hydrationSeq = ++hydrationSeqRef.current;
		requestSeqRef.current += 1;
		setOcclusionFrame(null);
		setOptimisticLoading(false);
		setOptimisticError(undefined);
		const api = getBrowserApi();
		if (!api) {
			setTabs([]);
			setActiveTabId(null);
			setAddress(fallbackUrlRef.current);
			return;
		}
		void api
			.listTabs(workspaceId)
			.then((snapshot) => {
				if (hydrationSeq !== hydrationSeqRef.current || workspaceIdRef.current !== workspaceId) return;
				syncWorkspaceSnapshot(snapshot);
			})
			.catch(() => undefined);
	}, [workspaceId, syncWorkspaceSnapshot]);

	// 订阅主进程宿主事件：按 workspaceId + tabId 精确过滤，绝不串台。
	useEffect(() => {
		const api = getBrowserApi();
		if (!api?.onEvent) return;
		return api.onEvent((event: BrowserHostEvent) => {
			if (event.type === "workspace-updated") {
				if (event.snapshot.workspaceId !== workspaceIdRef.current) return;
				syncWorkspaceSnapshot(event.snapshot);
				return;
			}
			if (event.type === "tab-updated") {
				const { tab } = event;
				if (tab.workspaceId !== workspaceIdRef.current) return;
				setTabs((prev) => {
					const index = prev.findIndex((item) => item.tabId === tab.tabId);
					if (index < 0) return [...prev, tab];
					const next = prev.slice();
					next[index] = tab;
					return next;
				});
				if (activeTabRef.current?.tabId === tab.tabId) {
					setOptimisticLoading(false);
					setOptimisticError(undefined);
					setWorkspaceUrl({ workspaceId: tab.workspaceId, url: tab.url || null });
					if (!addressFocusedRef.current) {
						setAddress(tab.url);
					}
				}
				return;
			}
			if (event.type === "reveal-requested") {
				if (event.workspaceId !== workspaceIdRef.current) return;
				setActiveTabId(event.tabId);
				revealBrowserTab(event.workspaceId);
			}
		});
	}, [revealBrowserTab, setWorkspaceUrl, syncWorkspaceSnapshot]);

	// 切换同工作空间下的标签时同步地址栏并递增请求代际号，确保旧标签迟到的异步响应不会回写到新标签。
	const prevTabIdRef = useRef<string | null>(effectiveTabId);
	useEffect(() => {
		if (prevTabIdRef.current === effectiveTabId) return;
		prevTabIdRef.current = effectiveTabId;
		requestSeqRef.current += 1;
		setOptimisticLoading(false);
		setOptimisticError(undefined);
		setOcclusionFrame(null);
		setAddress(activeTabRef.current?.url ?? "");
	}, [effectiveTabId]);

	// 监听 DOM 模态框/下拉菜单/Popover 遮挡（仅在浏览器页签激活时挂载观察器）。
	useEffect(() => {
		if (!isTabActive || typeof MutationObserver === "undefined" || typeof document === "undefined") {
			setDomOverlayBlocked(false);
			return;
		}
		const evaluate = () => {
			setDomOverlayBlocked(hasIntersectingDomOverlay(viewportRef.current));
		};
		evaluate();
		const observer = new MutationObserver(evaluate);
		observer.observe(document.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["data-state", "aria-hidden", "style", "class"],
		});
		window.addEventListener("resize", evaluate);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", evaluate);
		};
	}, [isTabActive]);

	const floatingCovered = isCoveredByHigherFloatingTab(viewportRef.current, floatingTabs);
	const panelVisible = panelOpen || isBrowserFloating;
	const occluded =
		captureActive || occlusionCount > 0 || domOverlayBlocked || isPanelResizing || isTabDragging || floatingCovered;

	const currentUrl = tabs.length > 0 ? (activeTab?.url ?? "") : fallbackUrl;
	const loading = optimisticLoading || activeTab?.isLoading === true;
	const rawError = optimisticError ?? activeTab?.loadError;
	const failed = Boolean(rawError);
	const hasPage = currentUrl !== "" || loading || failed;
	const shouldShowNative = Boolean(isTabActive && panelVisible && !occluded && effectiveTabId && hasPage && !failed);

	const wasNativeVisibleRef = useRef(false);
	const floatingLayoutSignature = useMemo(
		() =>
			floatingTabs
				.map((item) => `${item.key}:${item.x},${item.y},${item.width},${item.height},${item.zIndex}`)
				.join("|"),
		[floatingTabs],
	);
	const syncPresentation = useCallback(() => {
		void floatingLayoutSignature;
		const api = getBrowserApi();
		if (!api) return;
		const el = viewportRef.current;
		if (!shouldShowNative || !effectiveTabId || !el) {
			if (
				wasNativeVisibleRef.current &&
				occluded &&
				isTabActive &&
				panelVisible &&
				effectiveTabId &&
				hasPage &&
				!failed
			) {
				const snapSeq = requestSeqRef.current;
				const snapWorkspace = workspaceId;
				const snapTabId = effectiveTabId;
				void api
					.captureSnapshot(snapWorkspace, snapTabId)
					.then((frame) => {
						if (
							frame &&
							snapSeq === requestSeqRef.current &&
							workspaceIdRef.current === snapWorkspace &&
							activeTabRef.current?.tabId === snapTabId
						) {
							setOcclusionFrame(frame);
						}
					})
					.catch(() => undefined);
			}
			wasNativeVisibleRef.current = false;
			void api.hidePresentation().catch(() => undefined);
			return;
		}
		const rect = el.getBoundingClientRect();
		if (rect.width < 1 || rect.height < 1) {
			wasNativeVisibleRef.current = false;
			void api.hidePresentation().catch(() => undefined);
			return;
		}
		wasNativeVisibleRef.current = true;
		setOcclusionFrame(null);
		void api
			.setPresentation({
				workspaceId,
				tabId: effectiveTabId,
				visible: true,
				bounds: {
					x: rect.left,
					y: rect.top,
					width: rect.width,
					height: rect.height,
				},
			})
			.catch(() => undefined);
	}, [
		floatingLayoutSignature,
		shouldShowNative,
		effectiveTabId,
		occluded,
		isTabActive,
		panelVisible,
		hasPage,
		failed,
		workspaceId,
	]);

	useLayoutEffect(() => {
		syncPresentation();
	}, [syncPresentation]);

	useEffect(() => {
		const el = viewportRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => syncPresentation());
		observer.observe(el);
		window.addEventListener("resize", syncPresentation);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", syncPresentation);
		};
	}, [syncPresentation]);

	// 组件卸载时仅隐藏展示层（park 到后台），绝不销毁主进程网页。
	useEffect(() => {
		return () => {
			const api = getBrowserApi();
			if (api) void api.hidePresentation().catch(() => undefined);
		};
	}, []);

	const onSelectTab = useCallback(
		(tabId: string) => {
			if (tabId === effectiveTabId) return;
			requestSeqRef.current += 1;
			setActiveTabId(tabId);
			setOcclusionFrame(null);
			const target = tabs.find((item) => item.tabId === tabId);
			if (target && !addressFocusedRef.current) setAddress(target.url);
			const api = getBrowserApi();
			if (api) {
				void api.selectTab(workspaceId, tabId).catch(() => undefined);
			}
		},
		[effectiveTabId, tabs, workspaceId],
	);

	const onCreateTab = useCallback(() => {
		const seq = ++requestSeqRef.current;
		const api = getBrowserApi();
		if (!api) return;
		void api
			.createTab({ workspaceId, activate: true })
			.then((created) => {
				if (seq !== requestSeqRef.current || workspaceIdRef.current !== workspaceId) return;
				setActiveTabId(created.tabId);
				setAddress(created.url);
				requestAnimationFrame(() => addressInputRef.current?.focus());
			})
			.catch(() => undefined);
	}, [workspaceId]);

	const onCloseTab = useCallback(
		(tabId: string) => {
			const seq = ++requestSeqRef.current;
			const api = getBrowserApi();
			if (!api) return;
			void api
				.closeTab(workspaceId, tabId)
				.then((snapshot) => {
					if (seq !== requestSeqRef.current || workspaceIdRef.current !== workspaceId) return;
					syncWorkspaceSnapshot(snapshot);
				})
				.catch(() => undefined);
		},
		[workspaceId, syncWorkspaceSnapshot],
	);

	const navigate = useCallback(
		(raw: string) => {
			const trimmed = raw.trim();
			if (!trimmed) return;
			const seq = ++requestSeqRef.current;
			const targetWorkspace = workspaceId;
			const targetTabId = effectiveTabId ?? undefined;
			setOptimisticLoading(true);
			setOptimisticError(undefined);
			setWorkspaceUrl({ workspaceId: targetWorkspace, url: trimmed });

			const api = getBrowserApi();
			if (!api) return;
			void api
				.navigate({
					workspaceId: targetWorkspace,
					tabId: targetTabId,
					url: trimmed,
					activate: true,
				})
				.then((state) => {
					if (seq !== requestSeqRef.current || workspaceIdRef.current !== targetWorkspace) return;
					setOptimisticLoading(false);
					if (state) {
						setActiveTabId(state.tabId);
						if (!addressFocusedRef.current) setAddress(state.url);
					}
				})
				.catch(() => {
					if (seq !== requestSeqRef.current || workspaceIdRef.current !== targetWorkspace) return;
					setOptimisticLoading(false);
					setOptimisticError("NAVIGATION_FAILED");
				});
		},
		[effectiveTabId, setWorkspaceUrl, workspaceId],
	);

	const onAddressSubmit = useCallback(
		(event: FormEvent) => {
			event.preventDefault();
			addressInputRef.current?.blur();
			navigate(address);
		},
		[address, navigate],
	);

	const runAction = useCallback(
		(action: "back" | "forward" | "reload" | "stop") => {
			const api = getBrowserApi();
			if (!api || !effectiveTabId) return;
			void api.action(workspaceId, effectiveTabId, action).catch(() => undefined);
		},
		[effectiveTabId, workspaceId],
	);

	const onRetry = useCallback(() => {
		setOptimisticError(undefined);
		if (currentUrl) {
			navigate(currentUrl);
		} else if (address.trim()) {
			navigate(address);
		} else {
			runAction("reload");
		}
	}, [address, currentUrl, navigate, runAction]);

	const onToggleAudioMute = useCallback(() => {
		const api = getBrowserApi();
		if (!api || !effectiveTabId) return;
		const nextMuted = !(activeTab?.audioMuted ?? false);
		void api.setAudioMuted(workspaceId, effectiveTabId, nextMuted).catch(() => undefined);
	}, [activeTab?.audioMuted, effectiveTabId, workspaceId]);

	const onOpenExternal = useCallback(() => {
		const api = getBrowserApi();
		if (api && effectiveTabId) {
			void api.openExternal(workspaceId, effectiveTabId).catch(() => undefined);
			return;
		}
		if (currentUrl) void window.tengen?.shell?.openExternal(currentUrl);
	}, [currentUrl, effectiveTabId, workspaceId]);

	const onAddressFocus = useCallback(() => {
		addressFocusedRef.current = true;
		addressInputRef.current?.select();
	}, []);

	const onAddressBlur = useCallback(() => {
		addressFocusedRef.current = false;
	}, []);

	useShortcutScope({
		id: "surface:builtin-browser",
		kind: "surface",
		active: isTabActive && panelVisible && !captureActive,
		exclusive: false,
		bindings: [
			{ key: "mod+t", run: onCreateTab, when: "not-editable" },
			{
				key: "mod+w",
				run: () => {
					if (effectiveTabId) onCloseTab(effectiveTabId);
				},
				when: "not-editable",
			},
			{ key: "mod+r", run: () => runAction("reload"), when: "not-editable" },
			{
				key: "mod+l",
				run: () => {
					addressInputRef.current?.focus();
					addressInputRef.current?.select();
				},
				when: "always",
			},
		],
	});

	const labels = useMemo(
		(): BrowserPanelLabels => ({
			noSession: t("browser.noSession"),
			back: t("browser.back"),
			forward: t("browser.forward"),
			stop: t("browser.stop"),
			reload: t("browser.reload"),
			addressPlaceholder: t("browser.addressPlaceholder"),
			openExternal: t("browser.openExternal"),
			empty: t("browser.empty"),
			loading: t("browser.loading"),
			failed: t("browser.failed"),
			retry: t("browser.retry"),
			newTab: t("browser.newTab"),
			closeTab: t("browser.closeTab"),
			untitledTab: t("browser.untitledTab"),
			mute: t("browser.mute"),
			unmute: t("browser.unmute"),
		}),
		[t],
	);

	const panelTabs = useMemo(() => tabs.map(toPanelTabItem), [tabs]);
	const audio = useMemo<BrowserPanelAudioControl>(
		() => ({
			muted: activeTab?.audioMuted === true,
			audible: activeTab?.audible === true,
			disabled: !effectiveTabId || !hasPage,
			onToggle: onToggleAudioMute,
		}),
		[activeTab?.audible, activeTab?.audioMuted, effectiveTabId, hasPage, onToggleAudioMute],
	);

	const effectiveFrozenFrame = captureActive
		? (captureFrozenFrame ?? occlusionFrame)
		: occluded
			? occlusionFrame
			: null;

	const errorKey = resolveErrorKey(rawError);
	return {
		workspaceId,
		activeTabId: effectiveTabId,
		labels,
		address,
		canBack: activeTab?.canGoBack === true,
		canForward: activeTab?.canGoForward === true,
		loading,
		failed,
		failedMessage: errorKey ? t(errorKey) : undefined,
		hasPage,
		currentUrl,
		viewportRef,
		addressInputRef,
		frozenFrame: effectiveFrozenFrame,
		tabs: panelTabs,
		audio,
		onSelectTab,
		onCloseTab,
		onCreateTab,
		onAddressChange: setAddress,
		onAddressFocus,
		onAddressBlur,
		onAddressSubmit,
		onBack: () => runAction("back"),
		onForward: () => runAction("forward"),
		onStop: () => runAction("stop"),
		onReload: () => runAction("reload"),
		onOpenExternal,
		onRetry,
	};
}
