import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import type {
	BrowserCreateTabInput,
	BrowserFrozenFrame,
	BrowserHostEvent,
	BrowserNavigateInput,
	BrowserNavigationAction,
	BrowserPresentationInput,
	BrowserTabState,
	BrowserWorkspaceSnapshot,
} from "../../shared/builtin-browser.js";
import { BrowserBackingHost } from "./backing-host.js";
import { type BrowserConsoleMessage, type BrowserSnapshotResult, BuiltinBrowserCdp } from "./browser-cdp.js";
import { BuiltinBrowserPane, type HostWindowLike, type PaneStateSnapshot } from "./browser-pane.js";
import { clampGuestBounds, extractOrigin, scaleGuestRect } from "./url-policy.js";

const DEFAULT_MAX_LIVE_BACKGROUND_PANES = 8;
const DEFAULT_CDP_TIMEOUT_MS = 30_000;

interface BrowserPageRecord {
	readonly key: string;
	readonly workspaceId: string;
	readonly tabId: string;
	readonly pane: BuiltinBrowserPane;
	readonly cdp: BuiltinBrowserCdp;
	state: PaneStateSnapshot;
	started: boolean;
	navigating: boolean;
	navigationVersion: number;
	lastActiveAt: number;
	agentBusy: number;
}

export interface BuiltinBrowserHostOptions {
	backingHost?: BrowserBackingHost;
	maxLiveBackgroundPanes?: number;
	cdpTimeoutMs?: number;
	initialTheme?: "light" | "dark";
	getZoomFactor?: () => number;
	createPane?: (input: {
		backingHost: BrowserBackingHost;
		initialTheme: "light" | "dark";
		onState: (state: PaneStateSnapshot) => void;
		onOpenNewTab: (url: string) => void;
	}) => BuiltinBrowserPane;
	now?: () => number;
	createTabId?: () => string;
}

function pageKey(workspaceId: string, tabId: string): string {
	return JSON.stringify([workspaceId, tabId]);
}

function unavailableError(message: string): Error & { code: string } {
	return Object.assign(new Error(message), { code: "UNAVAILABLE" });
}

/**
 * 主进程内置浏览器宿主（唯一事实源）。
 *
 * - 按 `(workspaceId, tabId)` 拥有所有存活页面，与 Renderer DOM 生命周期解耦；
 * - 切标签、切工作空间、收起面板只变更原生视图的可见性与挂载点，绝不重载网页；
 * - 后台页面通过 `BrowserBackingHost` 离屏保活，并受有界 LRU 休眠治理防止内存无限增长；
 * - 渲染进程刷新/HMR 时仅 `detachPresentation()`，页面全部保留供 Renderer 重新水合；
 * - Agent 伴随式调试工具按受信任 `sessionId` 独立绑定标签页，绝不串台到其他会话的可见页。
 */
export class BuiltinBrowserHost {
	private readonly backingHost: BrowserBackingHost;
	private readonly maxLiveBackgroundPanes: number;
	private readonly cdpTimeoutMs: number;
	private readonly getZoomFactor: () => number;
	private readonly createPaneFn: NonNullable<BuiltinBrowserHostOptions["createPane"]>;
	private readonly now: () => number;
	private readonly createTabId: () => string;

	private readonly pages = new Map<string, BrowserPageRecord>();
	private readonly workspaceTabs = new Map<string, string[]>();
	private readonly activeTabByWorkspace = new Map<string, string>();
	private readonly connectedTabBySession = new Map<string, { workspaceId: string; tabId: string }>();
	private readonly listeners = new Set<(event: BrowserHostEvent) => void>();

	private window: HostWindowLike | null = null;
	private theme: "light" | "dark";
	private presentedPage: BrowserPageRecord | null = null;
	private presentation: BrowserPresentationInput | null = null;

	constructor(options: BuiltinBrowserHostOptions = {}) {
		this.backingHost = options.backingHost ?? new BrowserBackingHost();
		this.maxLiveBackgroundPanes = Math.max(0, options.maxLiveBackgroundPanes ?? DEFAULT_MAX_LIVE_BACKGROUND_PANES);
		this.cdpTimeoutMs = Math.max(100, options.cdpTimeoutMs ?? DEFAULT_CDP_TIMEOUT_MS);
		this.theme = options.initialTheme ?? "dark";
		this.getZoomFactor = options.getZoomFactor ?? (() => 1);
		this.now = options.now ?? (() => Date.now());
		this.createTabId = options.createTabId ?? (() => `browser-tab:${randomUUID()}`);
		this.createPaneFn =
			options.createPane ??
			((paneOptions) =>
				new BuiltinBrowserPane({
					backingHost: paneOptions.backingHost,
					initialTheme: paneOptions.initialTheme,
					onState: paneOptions.onState,
					onOpenNewTab: paneOptions.onOpenNewTab,
				}));
	}

	onEvent(listener: (event: BrowserHostEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	setWindow(win: HostWindowLike | null): void {
		this.window = win;
		if (!win) {
			this.detachPresentation();
			for (const page of this.pages.values()) {
				page.pane.setWindow(null);
			}
			return;
		}
		for (const page of this.pages.values()) {
			page.pane.setWindow(win);
		}
		this.applyPresentation();
	}

	setTheme(theme: "light" | "dark"): void {
		if (this.theme === theme) return;
		this.theme = theme;
		for (const page of this.pages.values()) {
			page.pane.setTheme(theme);
		}
	}

	reapplyBounds(): void {
		this.applyPresentation();
	}

	/** 渲染进程重载/HMR 时仅摘下展示层，所有存活标签页保留在主进程等待重新水合。 */
	detachPresentation(): void {
		if (this.presentedPage) {
			this.presentedPage.pane.setVisible(false);
			this.presentedPage = null;
		}
		this.presentation = null;
	}

	listTabs(workspaceId: string): BrowserWorkspaceSnapshot {
		const id = workspaceId.trim();
		const tabIds = this.workspaceTabs.get(id) ?? [];
		const tabs: BrowserTabState[] = [];
		for (const tabId of tabIds) {
			const page = this.pages.get(pageKey(id, tabId));
			if (page) tabs.push(this.toTabState(page));
		}
		const active = this.activeTabByWorkspace.get(id) ?? null;
		return {
			workspaceId: id,
			tabs,
			activeTabId: active && tabs.some((tab) => tab.tabId === active) ? active : (tabs[0]?.tabId ?? null),
		};
	}

	async createTab(input: BrowserCreateTabInput): Promise<BrowserTabState> {
		const workspaceId = input.workspaceId.trim();
		if (!workspaceId) throw unavailableError("Workspace id is required");
		const page = this.allocatePage(workspaceId);
		if (input.activate !== false) {
			this.activeTabByWorkspace.set(workspaceId, page.tabId);
			page.lastActiveAt = this.now();
		}
		this.emitWorkspaceUpdated(workspaceId);
		const target = (input.path ?? input.url ?? "").trim();
		if (target) {
			await this.navigatePage(page, target);
		}
		return this.toTabState(page);
	}

	selectTab(workspaceId: string, tabId: string): BrowserTabState | null {
		const id = workspaceId.trim();
		const page = this.pages.get(pageKey(id, tabId));
		if (!page) return null;
		this.activeTabByWorkspace.set(id, tabId);
		page.lastActiveAt = this.now();
		this.emitWorkspaceUpdated(id);
		this.restoreIfDiscarded(page);
		return this.toTabState(page);
	}

	async navigate(input: BrowserNavigateInput): Promise<BrowserTabState | null> {
		const workspaceId = input.workspaceId.trim();
		if (!workspaceId) throw unavailableError("Workspace id is required");
		const target = (input.path ?? input.url ?? "").trim();

		let page: BrowserPageRecord | undefined;
		if (input.tabId) {
			page = this.pages.get(pageKey(workspaceId, input.tabId));
			if (!page) throw unavailableError("The requested browser tab is closed");
		} else if (input.reuseMatchingOrigin && target) {
			const origin = extractOrigin(target);
			if (origin) {
				const existingTabId = (this.workspaceTabs.get(workspaceId) ?? []).find((candidateId) => {
					const candidate = this.pages.get(pageKey(workspaceId, candidateId));
					return candidate ? extractOrigin(candidate.pane.getRememberedUrl()) === origin : false;
				});
				if (existingTabId) page = this.pages.get(pageKey(workspaceId, existingTabId));
			}
		}

		if (!page) {
			if (input.newTab) {
				page = this.allocatePage(workspaceId);
			} else {
				const activeTabId = this.activeTabByWorkspace.get(workspaceId);
				page = activeTabId ? this.pages.get(pageKey(workspaceId, activeTabId)) : undefined;
				if (!page) {
					const firstTabId = this.workspaceTabs.get(workspaceId)?.[0];
					page = firstTabId ? this.pages.get(pageKey(workspaceId, firstTabId)) : undefined;
				}
				if (!page) {
					page = this.allocatePage(workspaceId);
				}
			}
		}

		if (input.activate !== false) {
			this.activeTabByWorkspace.set(workspaceId, page.tabId);
			page.lastActiveAt = this.now();
		}
		this.emitWorkspaceUpdated(workspaceId);
		if (!target) return this.toTabState(page);
		return this.navigatePage(page, target);
	}

	action(workspaceId: string, tabId: string, action: BrowserNavigationAction): void {
		const page = this.pages.get(pageKey(workspaceId.trim(), tabId));
		if (!page) return;
		if (action === "reload" && page.state.discarded) {
			this.restoreIfDiscarded(page);
			return;
		}
		page.pane.action(action);
	}

	setAudioMuted(workspaceId: string, tabId: string, muted: boolean): boolean {
		const page = this.pages.get(pageKey(workspaceId.trim(), tabId));
		if (!page) return false;
		return page.pane.setAudioMuted(muted);
	}

	openExternal(workspaceId: string, tabId: string): void {
		const page = this.pages.get(pageKey(workspaceId.trim(), tabId));
		if (!page) return;
		page.pane.openExternal();
	}

	setPresentation(input: BrowserPresentationInput): void {
		this.presentation = {
			workspaceId: input.workspaceId.trim(),
			tabId: input.tabId,
			visible: input.visible,
			bounds: input.bounds,
		};
		this.applyPresentation();
	}

	hidePresentation(): void {
		if (this.presentation) {
			this.presentation = { ...this.presentation, visible: false };
		}
		this.applyPresentation();
	}

	async captureFrozenFrame(
		workspaceId: string,
		tabId: string,
		format: "png" | "jpeg" = "jpeg",
	): Promise<BrowserFrozenFrame | null> {
		const page = this.pages.get(pageKey(workspaceId.trim(), tabId));
		if (!page) return null;
		return page.pane.captureFrozenFrame(format);
	}

	resolveWebContents(workspaceId: string, tabId: string): WebContents | null {
		const page = this.pages.get(pageKey(workspaceId.trim(), tabId));
		if (!page) return null;
		return page.pane.getWebContents();
	}

	withStableViewport<T>(workspaceId: string, tabId: string, operation: (wc: WebContents) => Promise<T>): Promise<T> {
		const page = this.pages.get(pageKey(workspaceId.trim(), tabId));
		if (!page) return Promise.reject(unavailableError("Browser tab is not available"));
		return page.pane.withStableViewport(operation);
	}

	closeTab(workspaceId: string, tabId: string): BrowserWorkspaceSnapshot {
		const id = workspaceId.trim();
		const key = pageKey(id, tabId);
		const page = this.pages.get(key);
		if (page) {
			this.pages.delete(key);
			page.navigationVersion += 1;
			page.cdp.detach(page.pane.getWebContents() ?? undefined);
			page.pane.dispose();
			if (this.presentedPage === page) {
				this.presentedPage = null;
			}
		}

		const list = this.workspaceTabs.get(id);
		if (list) {
			const idx = list.indexOf(tabId);
			if (idx >= 0) {
				list.splice(idx, 1);
				if (this.activeTabByWorkspace.get(id) === tabId) {
					const fallback = list[Math.min(idx, list.length - 1)] ?? list[0];
					if (fallback) this.activeTabByWorkspace.set(id, fallback);
					else this.activeTabByWorkspace.delete(id);
				}
			}
			if (list.length === 0) {
				this.workspaceTabs.delete(id);
				this.activeTabByWorkspace.delete(id);
			}
		}

		for (const [sessionId, binding] of this.connectedTabBySession) {
			if (binding.workspaceId === id && binding.tabId === tabId) {
				this.connectedTabBySession.delete(sessionId);
			}
		}

		if (this.presentation && this.presentation.workspaceId === id && this.presentation.tabId === tabId) {
			this.presentation = null;
		}
		this.applyPresentation();
		const snapshot = this.listTabs(id);
		this.emit({ type: "workspace-updated", snapshot });
		return snapshot;
	}

	closeWorkspace(workspaceId: string): void {
		const id = workspaceId.trim();
		const tabIds = [...(this.workspaceTabs.get(id) ?? [])];
		for (const tabId of tabIds) {
			this.closeTab(id, tabId);
		}
		this.workspaceTabs.delete(id);
		this.activeTabByWorkspace.delete(id);
	}

	closeSession(sessionId: string): void {
		this.connectedTabBySession.delete(sessionId.trim());
	}

	dispose(): void {
		this.detachPresentation();
		for (const page of this.pages.values()) {
			page.navigationVersion += 1;
			page.cdp.detach(page.pane.getWebContents() ?? undefined);
			page.pane.dispose();
		}
		this.pages.clear();
		this.workspaceTabs.clear();
		this.activeTabByWorkspace.clear();
		this.connectedTabBySession.clear();
		this.backingHost.dispose();
	}

	// =========================================================================
	// Phase 3: 伴随式 Agent CDP 工具边界（按受信任 sessionId 显式绑定，绝不串会话）
	// =========================================================================

	getConnectedTabForSession(sessionId: string): { workspaceId: string; tabId: string } | null {
		return this.connectedTabBySession.get(sessionId.trim()) ?? null;
	}

	async agentNavigate(input: {
		sessionId: string;
		workspaceId: string;
		url?: string;
		path?: string;
		tabId?: string;
		newTab?: boolean;
		reveal?: boolean;
	}): Promise<BrowserTabState | null> {
		const sessionId = input.sessionId.trim();
		const workspaceId = input.workspaceId.trim();
		if (!sessionId || !workspaceId) throw unavailableError("Session and workspace id are required");
		const target = (input.path ?? input.url ?? "").trim();
		if (!target) throw unavailableError("A URL or workspace file path is required");

		let page: BrowserPageRecord | undefined;
		if (input.tabId) {
			page = this.pages.get(pageKey(workspaceId, input.tabId));
			if (!page) throw unavailableError("The target browser tab is closed");
		} else if (!input.newTab) {
			const connected = this.connectedTabBySession.get(sessionId);
			if (connected && connected.workspaceId === workspaceId) {
				page = this.pages.get(pageKey(connected.workspaceId, connected.tabId));
			}
			if (!page) {
				const activeId = this.activeTabByWorkspace.get(workspaceId);
				if (activeId) page = this.pages.get(pageKey(workspaceId, activeId));
			}
		}

		const created = !page;
		if (!page) {
			page = this.allocatePage(workspaceId);
		}
		this.connectedTabBySession.set(sessionId, { workspaceId, tabId: page.tabId });
		if (created && !this.activeTabByWorkspace.has(workspaceId)) {
			this.activeTabByWorkspace.set(workspaceId, page.tabId);
		}
		this.emitWorkspaceUpdated(workspaceId);
		if (input.reveal) {
			this.emit({ type: "reveal-requested", workspaceId, tabId: page.tabId });
		}
		return this.withAgentLease(page, () => this.navigatePage(page, target, { workspaceOnlyLocalFiles: true }));
	}

	async agentSnapshot(input: {
		sessionId: string;
		workspaceId: string;
		tabId?: string;
	}): Promise<BrowserSnapshotResult & { tabId: string }> {
		const page = await this.requireAgentLivePage(input);
		return this.withAgentLease(page, async () => {
			const wc = this.requireLiveWebContents(page);
			const result = await this.withCdpDeadline(page, wc, () => page.cdp.snapshot(wc), "snapshot");
			return { ...result, tabId: page.tabId };
		});
	}

	async agentScreenshot(input: {
		sessionId: string;
		workspaceId: string;
		tabId?: string;
		fullPage?: boolean;
	}): Promise<{ mimeType: string; data: string; tabId: string; url: string }> {
		const page = await this.requireAgentLivePage(input);
		return this.withAgentLease(page, async () => {
			const shot = await page.pane.withStableViewport((wc) =>
				this.withCdpDeadline(page, wc, () => page.cdp.screenshot(wc, { fullPage: input.fullPage }), "screenshot"),
			);
			return { ...shot, tabId: page.tabId, url: page.pane.getRememberedUrl() };
		});
	}

	async agentClick(input: { sessionId: string; workspaceId: string; uid: string; tabId?: string }): Promise<void> {
		const page = await this.requireAgentLivePage(input);
		await this.withAgentLease(page, () =>
			page.pane.withStableViewport((wc) =>
				this.withCdpDeadline(page, wc, () => page.cdp.click(wc, input.uid), "click"),
			),
		);
	}

	async agentFill(input: {
		sessionId: string;
		workspaceId: string;
		uid: string;
		text: string;
		tabId?: string;
	}): Promise<void> {
		const page = await this.requireAgentLivePage(input);
		await this.withAgentLease(page, async () => {
			const wc = this.requireLiveWebContents(page);
			await this.withCdpDeadline(page, wc, () => page.cdp.fill(wc, input.uid, input.text), "fill");
		});
	}

	async agentEvaluate(input: {
		sessionId: string;
		workspaceId: string;
		expression: string;
		tabId?: string;
	}): Promise<unknown> {
		const page = await this.requireAgentLivePage(input);
		return this.withAgentLease(page, async () => {
			const wc = this.requireLiveWebContents(page);
			return this.withCdpDeadline(page, wc, () => page.cdp.evaluate(wc, input.expression), "evaluate");
		});
	}

	async agentConsole(input: {
		sessionId: string;
		workspaceId: string;
		limit?: number;
		tabId?: string;
	}): Promise<{ messages: BrowserConsoleMessage[]; tabId: string }> {
		const page = await this.requireAgentLivePage(input);
		return this.withAgentLease(page, async () => {
			const wc = this.requireLiveWebContents(page);
			await this.withCdpDeadline(page, wc, () => page.cdp.attach(wc), "console");
			return { messages: page.cdp.console(input.limit), tabId: page.tabId };
		});
	}

	async agentCdp(input: {
		sessionId: string;
		workspaceId: string;
		method: string;
		params?: unknown;
		tabId?: string;
	}): Promise<unknown> {
		const page = await this.requireAgentLivePage(input);
		return this.withAgentLease(page, async () => {
			if (input.method.trim() === "Page.captureScreenshot") {
				return page.pane.withStableViewport((wc) =>
					this.withCdpDeadline(page, wc, () => page.cdp.send(wc, input.method, input.params), "cdp screenshot"),
				);
			}
			const wc = this.requireLiveWebContents(page);
			return this.withCdpDeadline(
				page,
				wc,
				() => page.cdp.send(wc, input.method, input.params),
				`cdp ${input.method}`,
			);
		});
	}

	// =========================================================================
	// 内部辅助与有界 LRU 治理
	// =========================================================================

	private allocatePage(workspaceId: string): BrowserPageRecord {
		const tabId = this.createTabId();
		const key = pageKey(workspaceId, tabId);
		const record: BrowserPageRecord = {
			key,
			workspaceId,
			tabId,
			cdp: new BuiltinBrowserCdp(),
			started: false,
			navigating: false,
			navigationVersion: 0,
			lastActiveAt: this.now(),
			agentBusy: 0,
			state: {
				url: "",
				title: "",
				isLoading: false,
				canGoBack: false,
				canGoForward: false,
				audioMuted: false,
				audible: false,
				discarded: false,
			},
			pane: null as unknown as BuiltinBrowserPane,
		};

		const pane = this.createPaneFn({
			backingHost: this.backingHost,
			initialTheme: this.theme,
			onState: (paneState) => {
				if (this.pages.get(key) !== record) return;
				record.state = paneState;
				this.emit({ type: "tab-updated", tab: this.toTabState(record) });
			},
			onOpenNewTab: (url) => {
				if (this.pages.get(key) !== record) return;
				void this.createTab({ workspaceId, url, activate: true }).catch(() => undefined);
			},
		});
		(record as { pane: BuiltinBrowserPane }).pane = pane;
		pane.setWindow(this.window);

		this.pages.set(key, record);
		const tabs = this.workspaceTabs.get(workspaceId) ?? [];
		tabs.push(tabId);
		this.workspaceTabs.set(workspaceId, tabs);
		return record;
	}

	private async navigatePage(
		page: BrowserPageRecord,
		target: string,
		options: { workspaceOnlyLocalFiles?: boolean } = {},
	): Promise<BrowserTabState | null> {
		const version = ++page.navigationVersion;
		page.navigating = true;
		page.lastActiveAt = this.now();
		const isStillCurrent = () => this.pages.get(page.key) === page && page.navigationVersion === version;

		let result: PaneStateSnapshot | null = null;
		try {
			result = await page.pane.navigateAndWait(target, page.workspaceId, options);
		} catch (error) {
			if (!isStillCurrent()) return null;
			page.navigating = false;
			page.started = false;
			page.state = {
				...page.pane.getState(),
				url: target,
				isLoading: false,
				loadError: error instanceof Error ? error.message : String(error),
			};
			this.emit({ type: "tab-updated", tab: this.toTabState(page) });
			if (this.presentedPage === page) this.applyPresentation();
			return null;
		}
		if (!isStillCurrent()) return null;

		page.navigating = false;
		page.started = result !== null;
		page.state = result ?? page.pane.getState();
		this.emit({ type: "tab-updated", tab: this.toTabState(page) });
		this.evictBackgroundPanesIfNeeded(page);
		if (this.presentation?.workspaceId === page.workspaceId && this.presentation.tabId === page.tabId) {
			this.applyPresentation();
		}
		return result ? this.toTabState(page) : null;
	}

	private restoreIfDiscarded(page: BrowserPageRecord): void {
		if (!page.state.discarded || page.navigating) return;
		const url = page.pane.getRememberedUrl();
		if (!url) return;
		void this.navigatePage(page, url).catch(() => undefined);
	}

	private applyPresentation(): void {
		const spec = this.presentation;
		const targetPage =
			spec?.visible && spec.bounds ? (this.pages.get(pageKey(spec.workspaceId, spec.tabId)) ?? null) : null;

		if (this.presentedPage && this.presentedPage !== targetPage) {
			this.presentedPage.pane.setVisible(false);
			this.presentedPage = null;
		}

		if (!spec || !spec.visible || !spec.bounds || !targetPage || !this.window || this.window.isDestroyed()) {
			if (this.presentedPage) {
				this.presentedPage.pane.setVisible(false);
				this.presentedPage = null;
			}
			return;
		}

		if (targetPage.state.discarded) {
			this.restoreIfDiscarded(targetPage);
			return;
		}

		if (!targetPage.started || targetPage.state.loadError) {
			targetPage.pane.setVisible(false);
			return;
		}

		const [winWidth = 0, winHeight = 0] = this.window.getContentSize();
		const scaled = scaleGuestRect(spec.bounds, this.getZoomFactor());
		const clamped = clampGuestBounds({ x: 0, y: 0, width: winWidth, height: winHeight }, scaled);
		if (!clamped) {
			targetPage.pane.setVisible(false);
			this.presentedPage = null;
			return;
		}

		targetPage.lastActiveAt = this.now();
		targetPage.pane.setBounds(clamped);
		targetPage.pane.setVisible(true);
		this.presentedPage = targetPage;
		this.evictBackgroundPanesIfNeeded();
	}

	/**
	 * 有界 LRU 后台休眠：仅保留最近活跃的 N 个后台活页，豁免正在播放音频、加载中或有活跃操作的页面。
	 */
	private evictBackgroundPanesIfNeeded(protectedPage?: BrowserPageRecord): void {
		const liveBackground: BrowserPageRecord[] = [];
		for (const page of this.pages.values()) {
			if (page === this.presentedPage || page === protectedPage) continue;
			if (!page.pane.isLive()) continue;
			if (page.navigating || page.pane.isNavigating()) continue;
			if (page.pane.isAudible()) continue;
			if (page.pane.hasActiveOperations() || page.agentBusy > 0) continue;
			liveBackground.push(page);
		}
		if (liveBackground.length <= this.maxLiveBackgroundPanes) return;

		liveBackground.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
		const overflow = liveBackground.length - this.maxLiveBackgroundPanes;
		for (let i = 0; i < overflow; i += 1) {
			const victim = liveBackground[i];
			if (!victim) continue;
			victim.cdp.detach(victim.pane.getWebContents() ?? undefined);
			victim.pane.discard();
			victim.state = victim.pane.getState();
			this.emit({ type: "tab-updated", tab: this.toTabState(victim) });
		}
	}

	private async requireAgentLivePage(input: {
		sessionId: string;
		workspaceId: string;
		tabId?: string;
	}): Promise<BrowserPageRecord> {
		const sessionId = input.sessionId.trim();
		const workspaceId = input.workspaceId.trim();
		if (!sessionId || !workspaceId) throw unavailableError("Session and workspace id are required");

		let page: BrowserPageRecord | undefined;
		if (input.tabId) {
			page = this.pages.get(pageKey(workspaceId, input.tabId));
		} else {
			const connected = this.connectedTabBySession.get(sessionId);
			if (connected && connected.workspaceId === workspaceId) {
				page = this.pages.get(pageKey(connected.workspaceId, connected.tabId));
			}
			// 若尚未显式连接，只允许附着同工作空间中当前活跃的已有标签页，绝不跨会话/跨工作空间串台。
			if (!page) {
				const activeId = this.activeTabByWorkspace.get(workspaceId);
				if (activeId) {
					const candidate = this.pages.get(pageKey(workspaceId, activeId));
					if (candidate && (candidate.started || candidate.pane.getRememberedUrl())) {
						page = candidate;
						this.connectedTabBySession.set(sessionId, { workspaceId, tabId: candidate.tabId });
					}
				}
			}
		}

		if (!page) {
			throw unavailableError(
				"No built-in browser page is connected to this session. Call builtin_browser with action='navigate' first.",
			);
		}

		if (page.state.discarded) {
			const url = page.pane.getRememberedUrl();
			if (url) {
				await this.navigatePage(page, url, { workspaceOnlyLocalFiles: true });
			}
		}
		if (!page.started || !page.pane.getWebContents()) {
			throw unavailableError("The connected browser page has not loaded yet.");
		}
		page.lastActiveAt = this.now();
		return page;
	}

	private requireLiveWebContents(page: BrowserPageRecord): WebContents {
		const wc = page.pane.getWebContents();
		if (!wc || wc.isDestroyed()) throw unavailableError("Browser page is not available");
		return wc;
	}

	private async withAgentLease<T>(page: BrowserPageRecord, run: () => Promise<T>): Promise<T> {
		page.agentBusy += 1;
		try {
			return await run();
		} finally {
			page.agentBusy = Math.max(0, page.agentBusy - 1);
		}
	}

	private withCdpDeadline<T>(
		page: BrowserPageRecord,
		wc: WebContents,
		run: () => Promise<T>,
		label: string,
	): Promise<T> {
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<never>((_resolve, reject) => {
			timeout = setTimeout(() => {
				reject(
					Object.assign(new Error(`Builtin browser ${label} timed out after ${this.cdpTimeoutMs}ms`), {
						code: "TIMEOUT",
					}),
				);
				try {
					page.cdp.detach(wc);
				} catch {
					// Preserve timeout error
				}
			}, this.cdpTimeoutMs);
		});
		return Promise.race([Promise.resolve().then(run), timedOut]).finally(() => {
			if (timeout) clearTimeout(timeout);
		});
	}

	private toTabState(page: BrowserPageRecord): BrowserTabState {
		return {
			workspaceId: page.workspaceId,
			tabId: page.tabId,
			url: page.state.url,
			title: page.state.title,
			isLoading: page.state.isLoading || page.navigating,
			canGoBack: page.state.canGoBack,
			canGoForward: page.state.canGoForward,
			...(page.state.loadError ? { loadError: page.state.loadError } : {}),
			audioMuted: page.state.audioMuted,
			audible: page.state.audible,
			discarded: page.state.discarded,
			navigationVersion: page.navigationVersion,
			lastActiveAt: page.lastActiveAt,
		};
	}

	private emitWorkspaceUpdated(workspaceId: string): void {
		this.emit({ type: "workspace-updated", snapshot: this.listTabs(workspaceId) });
	}

	private emit(event: BrowserHostEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Isolate listener failures
			}
		}
	}
}
