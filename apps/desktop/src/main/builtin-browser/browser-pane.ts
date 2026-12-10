import { type FSWatcher, watch } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { View, WebContents, WebContentsView } from "electron";
import { browserThemeCss } from "../../shared/browser-theme-css.js";
import type { BrowserFrozenFrame, BrowserNavigationAction, BrowserRect } from "../../shared/builtin-browser.js";
import type { BackingWindowLike, BrowserBackingHost } from "./backing-host.js";
import { captureWebContentsBitmap } from "./capture-bitmap.js";
import { getElectronModule } from "./electron-runtime.js";
import {
	isAllowedHttpUrl,
	isPathWithinRoot,
	parseAllowedExternalUrl,
	resolveBrowserLocalFile,
	resolveNavigationTarget,
} from "./url-policy.js";

/** 所有工作空间的内置浏览器共享持久化 partition，登录态跨工作空间复用。 */
export const BUILTIN_BROWSER_PARTITION = "persist:tengen-browser";
const LIVE_RELOAD_DEBOUNCE_MS = 250;
const DEFAULT_NAVIGATE_TIMEOUT_MS = 15_000;

export interface PaneStateSnapshot {
	url: string;
	title: string;
	isLoading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	loadError?: string;
	audioMuted: boolean;
	audible: boolean;
	discarded: boolean;
}

export interface NativeViewLike {
	addChildView(view: View): void;
	removeChildView(view: View): void;
	setBounds(bounds: BrowserRect): void;
	getBounds(): BrowserRect;
	setVisible(visible: boolean): void;
}

export interface NativeWebContentsViewLike {
	readonly webContents: WebContents;
	setBounds(bounds: BrowserRect): void;
	getBounds(): BrowserRect;
	setVisible(visible: boolean): void;
}

export interface HostWindowLike extends BackingWindowLike {}

export interface BuiltinBrowserPaneOptions {
	backingHost: BrowserBackingHost;
	initialTheme: "light" | "dark";
	onState: (state: PaneStateSnapshot) => void;
	onOpenNewTab?: (url: string) => void;
	openExternal?: (url: string) => Promise<void> | undefined;
	openPath?: (filePath: string) => Promise<string> | undefined;
	createNativeViews?: () => { surface: View; view: WebContentsView };
	watchDir?: (dir: string, listener: () => void) => FSWatcher;
}

const configuredSessions = new WeakSet<Electron.Session>();

function ensureSessionPermissions(wc: WebContents): void {
	const sess = wc.session;
	if (!sess || configuredSessions.has(sess)) return;
	configuredSessions.add(sess);
	sess.setPermissionRequestHandler((_webContents, _permission, callback) => {
		callback(false);
	});
}

function createDefaultNativeViews(): { surface: View; view: WebContentsView } {
	const { View, WebContentsView } = getElectronModule();
	const view = new WebContentsView({
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			backgroundThrottling: true,
			partition: BUILTIN_BROWSER_PARTITION,
		},
	});
	const surface = new View();
	surface.addChildView(view);
	return { surface, view };
}

/**
 * 单个内置浏览器标签页的宿主封装。
 *
 * - 拥有独立 `WebContentsView` + 外层裁剪 `View`；
 * - 隐藏时停放到 `BrowserBackingHost` 保持 Chromium 渲染和输入能力，不重载；
 * - 用 `navigationEpoch` / `stateEventsEpoch` / `stateUrl` 拦截旧文档迟到事件，彻底防串台；
 * - 用 `operationTail` 串行化后台截图、冻结帧和输入操作，在入队前钉死 `WebContents` 实例；
 * - 支持 LRU `discard()` 释放内存并在重新激活时无损恢复 URL 与静音设置。
 */
export class BuiltinBrowserPane {
	private view: WebContentsView | null = null;
	private surface: View | null = null;
	private window: HostWindowLike | null = null;
	private attachedWindow: BackingWindowLike | null = null;
	private visible = false;
	private bounds: BrowserRect = { x: 0, y: 0, width: 0, height: 0 };
	private viewportPinned = false;
	private operationTail: Promise<void> = Promise.resolve();
	private activeOperations = 0;

	private fileRoot: string | null = null;
	private watcher: FSWatcher | null = null;
	private watchedDir: string | null = null;
	private reloadTimer: ReturnType<typeof setTimeout> | null = null;

	private navigationEpoch = 0;
	private stateEventsEpoch: number | null = null;
	private stateUrl: string | null = null;
	private nativeNavigationPending = false;
	private pendingTarget: string | null = null;
	private loadError: { url: string; message: string } | null = null;
	private cancelPending: (() => void) | null = null;

	private theme: "light" | "dark";
	private injectedCssKey: string | null = null;
	private audioMuted = false;
	private audible = false;
	private discarded = false;
	private rememberedUrl = "";
	private rememberedTitle = "";

	private readonly backingHost: BrowserBackingHost;
	private readonly onState: (state: PaneStateSnapshot) => void;
	private readonly onOpenNewTab?: (url: string) => void;
	private readonly openExternalFn: (url: string) => Promise<void> | undefined;
	private readonly openPathFn: (filePath: string) => Promise<string> | undefined;
	private readonly createNativeViews: () => { surface: View; view: WebContentsView };
	private readonly watchDirFn: (dir: string, listener: () => void) => FSWatcher;

	constructor(options: BuiltinBrowserPaneOptions) {
		this.backingHost = options.backingHost;
		this.theme = options.initialTheme;
		this.onState = options.onState;
		this.onOpenNewTab = options.onOpenNewTab;
		this.openExternalFn = options.openExternal ?? ((url) => getElectronModule().shell.openExternal(url));
		this.openPathFn = options.openPath ?? ((filePath) => getElectronModule().shell.openPath(filePath));
		this.createNativeViews = options.createNativeViews ?? createDefaultNativeViews;
		this.watchDirFn = options.watchDir ?? ((dir, listener) => watch(dir, { persistent: false }, listener));
	}

	setWindow(win: HostWindowLike | null): void {
		if (this.window === win) return;
		this.detach();
		this.window = win;
	}

	setTheme(theme: "light" | "dark"): void {
		if (this.theme === theme) return;
		this.theme = theme;
		this.syncThemeCss();
	}

	isLive(): boolean {
		return this.getWebContents() !== null;
	}

	isVisible(): boolean {
		return this.visible;
	}

	isAudible(): boolean {
		return this.audible && !this.audioMuted;
	}

	isNavigating(): boolean {
		return this.pendingTarget !== null;
	}

	hasActiveOperations(): boolean {
		return this.activeOperations > 0;
	}

	getRememberedUrl(): string {
		const liveUrl = this.getWebContents()?.getURL();
		if (liveUrl && liveUrl !== "about:blank") return liveUrl;
		return this.pendingTarget ?? this.loadError?.url ?? this.rememberedUrl;
	}

	getWebContents(): WebContents | null {
		const wc = this.view?.webContents;
		if (!wc || wc.isDestroyed()) return null;
		return wc;
	}

	getState(): PaneStateSnapshot {
		const wc = this.getWebContents();
		if (!wc) {
			return {
				url: this.loadError?.url ?? this.pendingTarget ?? this.rememberedUrl,
				title: this.rememberedTitle,
				isLoading: !this.loadError && this.pendingTarget !== null,
				...(this.loadError ? { loadError: this.loadError.message } : {}),
				canGoBack: false,
				canGoForward: false,
				audioMuted: this.audioMuted,
				audible: false,
				discarded: this.discarded,
			};
		}
		const liveUrl = wc.getURL();
		const url =
			this.loadError?.url ?? this.pendingTarget ?? (liveUrl === "about:blank" ? this.rememberedUrl : liveUrl);
		const title = wc.getTitle() || this.rememberedTitle;
		if (url) this.rememberedUrl = url;
		if (title) this.rememberedTitle = title;
		return {
			url,
			title,
			isLoading: !this.loadError && (this.pendingTarget !== null || wc.isLoading()),
			...(this.loadError ? { loadError: this.loadError.message } : {}),
			canGoBack: wc.navigationHistory.canGoBack(),
			canGoForward: wc.navigationHistory.canGoForward(),
			audioMuted: this.audioMuted,
			audible: this.audible,
			discarded: false,
		};
	}

	withStableViewport<T>(operation: (wc: WebContents) => Promise<T>): Promise<T> {
		// 入队前钉死 WebContents 实例，防止页被重建或销毁后旧操作落到新文档上。
		const wc = this.getWebContents();
		this.activeOperations += 1;
		const task = this.operationTail.then(async () => {
			if (!wc || wc.isDestroyed() || this.getWebContents() !== wc) {
				throw Object.assign(new Error("Browser page is not available"), { code: "UNAVAILABLE" });
			}
			const prevThrottled = wc.getBackgroundThrottling();
			this.viewportPinned = true;
			wc.setBackgroundThrottling(false);
			try {
				return await operation(wc);
			} finally {
				this.viewportPinned = false;
				if (!wc.isDestroyed()) wc.setBackgroundThrottling(prevThrottled);
				this.applyBounds();
			}
		});
		const settled = task.finally(() => {
			this.activeOperations = Math.max(0, this.activeOperations - 1);
		});
		this.operationTail = settled.then(
			() => undefined,
			() => undefined,
		);
		return settled;
	}

	async captureFrozenFrame(format: "png" | "jpeg" = "jpeg"): Promise<BrowserFrozenFrame | null> {
		if (!this.getWebContents()) return null;
		try {
			return await this.withStableViewport(async (wc) => {
				const captured = await captureWebContentsBitmap(wc, format, { quality: 80 });
				if (!captured || wc.isDestroyed()) return null;
				const mime = format === "png" ? "image/png" : "image/jpeg";
				return {
					dataUrl: `data:${mime};base64,${captured.base64}`,
					width: captured.width,
					height: captured.height,
					url: wc.getURL(),
				};
			});
		} catch {
			return null;
		}
	}

	async navigateAndWait(
		raw: string,
		fileRoot: string | null = null,
		options: { timeoutMs?: number; workspaceOnlyLocalFiles?: boolean } = {},
	): Promise<PaneStateSnapshot | null> {
		if (fileRoot) this.fileRoot = fileRoot;
		const resolved = resolveNavigationTarget(raw, this.fileRoot, {
			workspaceOnlyLocalFiles: options.workspaceOnlyLocalFiles,
		});
		if (!resolved.ok) {
			this.beginManagedNavigation();
			this.loadError = { url: raw.trim(), message: resolved.error };
			this.rememberedUrl = raw.trim();
			this.onState(this.getState());
			return null;
		}

		const target = resolved.url;
		const epoch = this.beginManagedNavigation();
		this.discarded = false;
		this.pendingTarget = target;
		this.rememberedUrl = target;
		this.loadError = null;
		if (resolved.localPath) {
			this.watchDirForReload(dirname(resolved.localPath));
		} else {
			this.clearLiveReload();
		}

		const view = this.ensureView();
		const wc = view.webContents;
		this.onState(this.getState());
		if (this.visible) this.attach();

		const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_NAVIGATE_TIMEOUT_MS);
		return new Promise<PaneStateSnapshot | null>((resolvePromise) => {
			let settled = false;
			let started = false;
			const destinations = new Set([target]);

			const finish = (committed: boolean, errorMessage?: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				wc.removeListener("did-start-navigation", onStart);
				wc.removeListener("did-navigate", onCommit);
				wc.removeListener("did-redirect-navigation", onRedirect);
				wc.removeListener("did-fail-load", onFailure);
				if (epoch !== this.navigationEpoch) {
					resolvePromise(null);
					return;
				}
				this.cancelPending = null;
				this.pendingTarget = null;
				if (errorMessage) this.loadError = { url: target, message: errorMessage };
				const state = this.getState();
				if (committed) {
					this.enableStateEvents(epoch, state.url);
					this.rememberedUrl = state.url;
					this.rememberedTitle = state.title;
				}
				this.onState(state);
				resolvePromise(committed ? state : null);
			};

			const onStart = (_event: unknown, url: string, inPlace: boolean, isMainFrame: boolean) => {
				if (isMainFrame && !inPlace && url === target) started = true;
			};
			const onRedirect = (_event: unknown, url: string, inPlace: boolean, isMainFrame: boolean) => {
				if (started && isMainFrame && !inPlace && epoch === this.navigationEpoch) {
					destinations.add(url);
				}
			};
			const onFailure = (
				_event: unknown,
				errorCode: number,
				errorDescription: string,
				validatedUrl: string,
				isMainFrame: boolean,
			) => {
				if (isMainFrame !== false && errorCode !== -3 && destinations.has(validatedUrl)) {
					finish(false, errorDescription || `ERR_${errorCode}`);
				}
			};
			const onCommit = (_event: unknown, url: string) => {
				if (started && epoch === this.navigationEpoch && destinations.has(url) && url === wc.getURL()) {
					finish(true);
				}
			};

			const timer = setTimeout(() => finish(false, "ERR_TIMED_OUT"), timeoutMs);
			this.cancelPending = () => finish(false);

			wc.on("did-start-navigation", onStart);
			wc.on("did-navigate", onCommit);
			wc.on("did-redirect-navigation", onRedirect);
			wc.on("did-fail-load", onFailure);

			void wc.loadURL(target).then(
				() => {
					if (destinations.has(wc.getURL())) finish(true);
				},
				(error: unknown) => {
					// ERR_ABORTED (-3) 通常由后续新导航打断，不覆盖新导航错误状态。
					const code = (error as { code?: string; errno?: number } | null)?.errno;
					if (code === -3) {
						finish(false);
						return;
					}
					finish(false, error instanceof Error ? error.message : String(error));
				},
			);
		});
	}

	action(action: BrowserNavigationAction): void {
		const wc = this.getWebContents();
		if (!wc) return;
		if (action === "stop" && this.pendingTarget) {
			const url = this.pendingTarget;
			this.cancelPending?.();
			this.loadError = { url, message: "ERR_ABORTED" };
			wc.stop();
			this.onState(this.getState());
			return;
		}
		if (action === "back" && wc.navigationHistory.canGoBack()) {
			this.nativeNavigationPending = this.hasCurrentStateEventScope();
			wc.navigationHistory.goBack();
		} else if (action === "forward" && wc.navigationHistory.canGoForward()) {
			this.nativeNavigationPending = this.hasCurrentStateEventScope();
			wc.navigationHistory.goForward();
		} else if (action === "reload") {
			this.loadError = null;
			this.nativeNavigationPending = this.hasCurrentStateEventScope();
			wc.reload();
		} else if (action === "stop") {
			wc.stop();
		}
	}

	setAudioMuted(muted: boolean): boolean {
		this.audioMuted = muted;
		const wc = this.getWebContents();
		if (wc) {
			wc.setAudioMuted(muted);
		}
		this.onState(this.getState());
		return true;
	}

	setBounds(bounds: BrowserRect): void {
		this.bounds = {
			x: Math.max(0, Math.round(bounds.x)),
			y: Math.max(0, Math.round(bounds.y)),
			width: Math.max(0, Math.round(bounds.width)),
			height: Math.max(0, Math.round(bounds.height)),
		};
		this.applyBounds();
	}

	setVisible(visible: boolean): void {
		this.visible = visible;
		if (!this.view) return;
		if (visible) this.attach();
		else this.park();
	}

	openExternal(): void {
		const url = this.getRememberedUrl();
		if (!url) return;
		const allowedExternal = parseAllowedExternalUrl(url);
		if (allowedExternal) {
			void this.openExternalFn(allowedExternal);
			return;
		}
		if (/^file:/i.test(url) && this.isAllowedFileUrl(url)) {
			try {
				void this.openPathFn(fileURLToPath(url));
			} catch {
				// Ignore malformed file URL
			}
		}
	}

	/**
	 * 休眠后台页：释放底层 WebContentsView 与文件监听，保留 URL、标题和静音偏好，
	 * 再次激活时由宿主按 rememberedUrl 懒重建。
	 */
	discard(): void {
		if (!this.view) return;
		this.rememberedUrl = this.getRememberedUrl();
		const wc = this.getWebContents();
		if (wc) {
			const title = wc.getTitle();
			if (title) this.rememberedTitle = title;
		}
		this.invalidateNavigation();
		this.clearLiveReload();
		this.detach();
		this.destroyView();
		this.audible = false;
		this.discarded = true;
		this.onState(this.getState());
	}

	dispose(): void {
		this.invalidateNavigation();
		this.clearLiveReload();
		this.detach();
		this.destroyView();
		this.audible = false;
	}

	private destroyView(): void {
		if (!this.view) return;
		const wc = this.getWebContents();
		this.surface?.removeChildView(this.view);
		this.view = null;
		this.surface = null;
		this.injectedCssKey = null;
		wc?.close();
	}

	private applyBounds(): void {
		if (this.visible) {
			this.surface?.setBounds(this.bounds);
		}
		if (this.view && this.visible && !this.viewportPinned && this.getWebContents()) {
			this.view.setBounds({ x: 0, y: 0, width: this.bounds.width, height: this.bounds.height });
		}
	}

	private attach(): void {
		if (!this.window || this.window.isDestroyed() || !this.surface) return;
		if (this.attachedWindow !== this.window) this.detach();
		const children = this.window.contentView.children;
		if (children.includes(this.surface) && children[children.length - 1] !== this.surface) {
			this.window.contentView.removeChildView(this.surface);
		}
		if (!this.window.contentView.children.includes(this.surface)) {
			this.window.contentView.addChildView(this.surface);
		}
		this.attachedWindow = this.window;
		this.surface.setVisible(true);
		this.view?.setVisible(true);
		this.applyBounds();
	}

	private park(): void {
		if (!this.surface || !this.view || !this.getWebContents()) return;
		if (this.attachedWindow && this.attachedWindow !== this.window && !this.attachedWindow.isDestroyed()) {
			return;
		}
		this.detach();
		const currentBounds = this.view.getBounds();
		const size = {
			width: currentBounds.width > 0 ? currentBounds.width : 1024,
			height: currentBounds.height > 0 ? currentBounds.height : 768,
		};
		if (currentBounds.width <= 0 || currentBounds.height <= 0) {
			this.view.setBounds({ x: 0, y: 0, ...size });
		}
		this.surface.setBounds({ x: 0, y: 0, ...size });
		this.surface.setVisible(true);
		this.view.setVisible(true);
		this.attachedWindow = this.backingHost.attach(this.surface, size);
	}

	private detach(): void {
		if (!this.surface) return;
		const owner = this.attachedWindow;
		if (owner && !owner.isDestroyed() && owner.contentView.children.includes(this.surface)) {
			owner.contentView.removeChildView(this.surface);
		}
		this.attachedWindow = null;
		this.backingHost.detach(this.surface);
	}

	private syncThemeCss(): void {
		const wc = this.getWebContents();
		if (!wc) return;
		const css = browserThemeCss(this.theme);
		void wc
			.insertCSS(css)
			.then((key) => {
				if (wc.isDestroyed() || this.getWebContents() !== wc) return;
				const staleKey = this.injectedCssKey;
				this.injectedCssKey = key;
				if (staleKey && staleKey !== key) {
					void wc.removeInsertedCSS(staleKey).catch(() => undefined);
				}
			})
			.catch(() => undefined);
	}

	private ensureView(): WebContentsView {
		if (this.view && this.getWebContents()) return this.view;
		this.detach();
		if (this.view) this.surface?.removeChildView(this.view);

		const { surface, view } = this.createNativeViews();
		surface.setVisible(this.visible);
		surface.setBounds(this.bounds);
		this.surface = surface;
		this.view = view;
		this.injectedCssKey = null;

		const wc = view.webContents;
		ensureSessionPermissions(wc);

		wc.setWindowOpenHandler(({ url }) => {
			if (isAllowedHttpUrl(url)) {
				if (this.onOpenNewTab) {
					this.onOpenNewTab(url);
				} else {
					void this.openExternalFn(url);
				}
				return { action: "deny" };
			}
			const external = parseAllowedExternalUrl(url);
			if (external) {
				void this.openExternalFn(external);
			}
			return { action: "deny" };
		});

		wc.on("will-navigate", (event, url) => {
			if (isAllowedHttpUrl(url)) {
				this.nativeNavigationPending = this.hasCurrentStateEventScope();
				return;
			}
			if (/^file:/i.test(url) && this.isAllowedFileUrl(url)) {
				this.nativeNavigationPending = this.hasCurrentStateEventScope();
				return;
			}
			event.preventDefault();
		});

		wc.on("dom-ready", () => {
			if (this.getWebContents() !== wc) return;
			this.syncThemeCss();
		});

		const pushIfInScope = () => {
			if (!this.hasCurrentStateEventScope()) return;
			const url = wc.getURL();
			if (this.stateUrl !== url) return;
			this.onState(this.getState());
		};

		wc.on("did-start-loading", pushIfInScope);
		wc.on("did-stop-loading", pushIfInScope);
		wc.on("page-title-updated", pushIfInScope);
		wc.on("did-navigate", (_event, url) => {
			if (!this.acceptNativeNavigation(url)) return;
			if (/^file:/i.test(url)) {
				try {
					this.watchDirForReload(dirname(fileURLToPath(url)));
				} catch {
					// Keep previous watcher
				}
			} else {
				this.clearLiveReload();
			}
			pushIfInScope();
		});
		wc.on("did-navigate-in-page", (_event, url, isMainFrame, processId, routingId) => {
			if (
				!isMainFrame ||
				!this.hasCurrentStateEventScope() ||
				url !== wc.getURL() ||
				(wc.mainFrame && (processId !== wc.mainFrame.processId || routingId !== wc.mainFrame.routingId))
			) {
				return;
			}
			this.enableStateEvents(this.navigationEpoch, url);
			pushIfInScope();
		});
		wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
			if (isMainFrame === false || errorCode === -3) return;
			if (this.acceptNativeNavigation(validatedUrl)) {
				this.loadError = { url: validatedUrl, message: errorDescription || `ERR_${errorCode}` };
				pushIfInScope();
			}
		});

		this.audible = false;
		if (this.audioMuted) wc.setAudioMuted(true);
		wc.on("audio-state-changed", (event) => {
			this.audible = event.audible;
			if (!this.hasCurrentStateEventScope()) return;
			this.onState(this.getState());
		});

		if (this.visible) this.attach();
		else this.park();
		return view;
	}

	private watchDirForReload(dir: string): void {
		if (this.watcher && this.watchedDir === dir) return;
		this.clearLiveReload();
		try {
			this.watcher = this.watchDirFn(dir, () => this.scheduleReload());
			this.watchedDir = dir;
		} catch {
			this.watcher = null;
			this.watchedDir = null;
		}
	}

	private scheduleReload(): void {
		if (this.reloadTimer) clearTimeout(this.reloadTimer);
		this.reloadTimer = setTimeout(() => {
			this.reloadTimer = null;
			const wc = this.getWebContents();
			if (wc?.getURL().startsWith("file:")) {
				wc.reloadIgnoringCache();
			}
		}, LIVE_RELOAD_DEBOUNCE_MS);
	}

	private clearLiveReload(): void {
		if (this.reloadTimer) {
			clearTimeout(this.reloadTimer);
			this.reloadTimer = null;
		}
		this.watcher?.close();
		this.watcher = null;
		this.watchedDir = null;
	}

	private isAllowedFileUrl(url: string): boolean {
		const localPath = resolveBrowserLocalFile(url, this.fileRoot);
		if (!localPath) return false;
		if (this.fileRoot && !/^ssh:\/\//i.test(this.fileRoot) && isPathWithinRoot(localPath, this.fileRoot)) {
			return true;
		}
		// 本地 HTML 文档允许跳转到本机其他已有文件；远程网页只能跳回工作空间内文件。
		return this.getWebContents()?.getURL().startsWith("file:") === true;
	}

	private invalidateNavigation(): void {
		this.cancelPending?.();
		this.cancelPending = null;
		this.pendingTarget = null;
		this.loadError = null;
		this.navigationEpoch += 1;
		this.stateEventsEpoch = null;
		this.stateUrl = null;
		this.nativeNavigationPending = false;
	}

	private beginManagedNavigation(): number {
		this.invalidateNavigation();
		return this.navigationEpoch;
	}

	private enableStateEvents(epoch: number, url: string): void {
		if (epoch !== this.navigationEpoch) return;
		this.stateEventsEpoch = epoch;
		this.stateUrl = url;
		this.nativeNavigationPending = false;
	}

	private hasCurrentStateEventScope(): boolean {
		return this.stateEventsEpoch === this.navigationEpoch && this.stateUrl !== null;
	}

	private acceptNativeNavigation(url: string): boolean {
		if (!this.hasCurrentStateEventScope()) return false;
		if (url === this.stateUrl) {
			this.nativeNavigationPending = false;
			return true;
		}
		if (!this.nativeNavigationPending) return false;
		this.stateUrl = url;
		this.nativeNavigationPending = false;
		return true;
	}
}
