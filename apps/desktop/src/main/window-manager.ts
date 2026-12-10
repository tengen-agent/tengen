import { join } from "node:path";
import { app, BrowserWindow, nativeTheme, screen } from "electron";
import { isSpeechInputBuildEnabled } from "../shared/feature-flags.js";
import { getWindowIconOverride } from "./app-icon/app-icon-service.js";
import { setAppMonitorWindowVisible } from "./app-monitor/app-monitor-service.js";
import { configureBuiltinBrowserHost, peekBuiltinBrowserHost } from "./builtin-browser/index.js";
import { type RendererConsoleLevel, shouldPersistRendererConsoleMessage } from "./logger/renderer-console-policy.js";
import { getAppLogger } from "./logger.js";
import { isAppSelfNavigation } from "./main-window-navigation.js";
import { openExternalUrl } from "./open-external.js";
import { configureMainWindowMediaPermissions } from "./speech-input/media-permissions.js";
import { attachUiZoom, getInitialTrafficLightPosition, getUiZoomFactor } from "./ui-zoom/ui-zoom-service.js";
import { readWindowPlacement, rememberWindowPlacement } from "./window-placement.js";

const isMac = process.platform === "darwin";
const appRoot = app.isPackaged ? app.getAppPath() : process.cwd();
const resDir = app.isPackaged ? appRoot : join(appRoot, "dist");
const buildDir = app.isPackaged ? join(process.resourcesPath, "build") : join(appRoot, "build");
const devServerUrl = process.env.TENGEN_DESKTOP_DEV_URL;
const RESIZE_OBSERVER_DELIVERY_WARNING = "ResizeObserver loop completed with undelivered notifications.";
const DEFAULT_WINDOW_SIZE = { width: 1280, height: 800 };
const MIN_WINDOW_SIZE = { width: 380, height: 600 };

function initialMainWindowBounds(): Pick<Electron.Rectangle, "width" | "height"> & Partial<Electron.Point> {
	const saved = readWindowPlacement().mainBounds;
	if (!saved) return DEFAULT_WINDOW_SIZE;

	const { workArea } = screen.getDisplayMatching(saved);
	const width = Math.max(MIN_WINDOW_SIZE.width, Math.min(saved.width, workArea.width));
	const height = Math.max(MIN_WINDOW_SIZE.height, Math.min(saved.height, workArea.height));
	return {
		x: workArea.x + Math.min(Math.max(saved.x - workArea.x, 0), Math.max(workArea.width - width, 0)),
		y: workArea.y + Math.min(Math.max(saved.y - workArea.y, 0), Math.max(workArea.height - height, 0)),
		width,
		height,
	};
}

function isChromiumResizeObserverDiagnostic(message: string, line: number, sourceId: string): boolean {
	return line === 0 && sourceId === "" && message === RESIZE_OBSERVER_DELIVERY_WARNING;
}

export const iconPath: Record<string, string> = {
	darwin: join(buildDir, "icon.icns"),
	win32: join(buildDir, "icon.ico"),
	linux: join(buildDir, "icon.png"),
};

// 彩色 PNG logo：用作原生拖拽图标等需要位图的场合。
export const appIconPngPath = join(buildDir, "icon.png");

// 托盘图标：单色线框水滴。
// macOS 用模板图（文件名以 Template 结尾，同目录 @2x 自动加载），系统随菜单栏深浅反色。
// Windows 按任务栏深浅二选一；Linux 仍用 iconPath.linux。
export const trayIconPaths = {
	macTemplate: join(buildDir, "tray", "mac", "trayTemplate.png"),
	winLightTaskbar: join(buildDir, "tray", "win", "tray-light-taskbar.ico"),
	winDarkTaskbar: join(buildDir, "tray", "win", "tray-dark-taskbar.ico"),
};

let mainWindow: BrowserWindow | null = null;

export function getMainWindow(): BrowserWindow | null {
	return mainWindow;
}

export function setMainWindow(win: BrowserWindow | null): void {
	mainWindow = win;
}

export function createWindow(): BrowserWindow {
	const windowLog = getAppLogger("window");
	const rendererLog = getAppLogger("renderer", "render");
	const preloadPath = join(resDir, "preload/index.js");
	const rendererPath = join(resDir, "renderer/index.html");
	windowLog.info("create", {
		devServerUrl,
		iconPath: iconPath[process.platform],
		preloadPath,
		rendererPath,
	});

	const win = new BrowserWindow({
		...initialMainWindowBounds(),
		show: false,
		// 最小尺寸：低于此值会过度收缩导致布局不可用。窄屏响应式在此宽度下仍生效。
		minWidth: MIN_WINDOW_SIZE.width,
		minHeight: MIN_WINDOW_SIZE.height,
		icon: getWindowIconOverride() ?? iconPath[process.platform],
		// macOS 不开 transparent：vibrancy 不需要它，只要下面的 backgroundColor 全透明即可。
		// 透明窗口无法被系统做遮挡剔除，旁边或背后的窗口一变化就要连带整窗重新合成，
		// 实测窗口自己完全静止时 WindowServer 仍多占约 10% GPU。
		transparent: false,
		frame: isMac,
		titleBarStyle: isMac ? "hiddenInset" : undefined,
		// 红绿灯位置由渲染进程实测页头图标中线后上报，ui-zoom-service 持续维护（含缩放、全屏进出）；
		// 这里只给首帧的初始值，不再写死页头相关的数字。
		trafficLightPosition: isMac ? getInitialTrafficLightPosition() : undefined,
		vibrancy: isMac ? "sidebar" : undefined,
		visualEffectState: isMac ? "active" : undefined,
		backgroundColor: isMac ? "#00000000" : nativeTheme.shouldUseDarkColors ? "#161616" : "#f5f5f7",
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			preload: preloadPath,
			webviewTag: false,
		},
	});
	mainWindow = win;
	const rememberBounds = () => {
		if (!win.isMinimized()) rememberWindowPlacement({ mainBounds: win.getNormalBounds() });
	};
	win.on("move", rememberBounds);
	win.on("resize", rememberBounds);
	attachUiZoom(mainWindow.webContents);
	if (isSpeechInputBuildEnabled()) {
		configureMainWindowMediaPermissions(mainWindow.webContents.session, mainWindow.webContents);
	}

	// 内置浏览器由主进程 BuiltinBrowserHost 拥有（WebContentsView），与渲染进程解耦：
	// 窗口缩放时重算占位洞边界，渲染进程整页刷新/HMR 时仅摘下展示层、保留存活页面。
	configureBuiltinBrowserHost({
		initialTheme: nativeTheme.shouldUseDarkColors ? "dark" : "light",
		getZoomFactor: getUiZoomFactor,
		openExternal: openExternalUrl,
	}).setWindow(mainWindow);
	mainWindow.on("resize", () => {
		peekBuiltinBrowserHost()?.reapplyBounds();
	});
	mainWindow.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
		if (isMainFrame && !isInPlace) {
			peekBuiltinBrowserHost()?.detachPresentation();
		}
	});
	setAppMonitorWindowVisible(mainWindow.isVisible());

	mainWindow.on("ready-to-show", () => {
		windowLog.info("ready-to-show");
	});
	mainWindow.on("show", () => {
		windowLog.info("show");
		setAppMonitorWindowVisible(true);
	});
	mainWindow.on("hide", () => {
		windowLog.info("hide");
		setAppMonitorWindowVisible(false);
	});
	mainWindow.on("close", () => {
		windowLog.info("close");
	});
	mainWindow.on("closed", () => {
		windowLog.info("closed");
		peekBuiltinBrowserHost()?.setWindow(null);
		setAppMonitorWindowVisible(false);
	});
	mainWindow.webContents.on("did-finish-load", () => {
		windowLog.info("did-finish-load", mainWindow?.webContents.getURL());
	});
	mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
		windowLog.error("did-fail-load", {
			errorCode,
			errorDescription,
			validatedURL,
			isMainFrame,
		});
	});
	mainWindow.webContents.on("preload-error", (_event, preloadPathForError, error) => {
		windowLog.error("preload-error", { preloadPath: preloadPathForError, error });
	});
	mainWindow.webContents.on("console-message", (_event, level, message, line, sourceId) => {
		// Chromium defers remaining ResizeObserver callbacks to the next frame while a split pane is
		// continuously resized. It reports that normal delivery behavior as an internal console error.
		if (isChromiumResizeObserverDiagnostic(message, line, sourceId)) return;
		const levelLabel: RendererConsoleLevel = (["log", "info", "warn", "error"] as const)[level] ?? "log";
		if (!shouldPersistRendererConsoleMessage(levelLabel, message)) return;
		rendererLog[levelLabel](`[${sourceId}:${line}] ${message}`);
	});
	mainWindow.webContents.on("unresponsive", () => {
		windowLog.error("unresponsive");
	});
	mainWindow.webContents.on("responsive", () => {
		windowLog.info("responsive");
	});
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		void openExternalUrl(url).catch((error: unknown) => {
			windowLog.error("open external failed", { url, error });
		});
		return { action: "deny" };
	});
	const mainContents = mainWindow.webContents;
	mainContents.on("will-navigate", (event) => {
		const { url } = event;
		if (isAppSelfNavigation(url, mainContents.getURL())) return;
		event.preventDefault();
		windowLog.warn("blocked main window navigation", { url });
		if (/^(https?|mailto):/i.test(url)) {
			void openExternalUrl(url).catch((error: unknown) => {
				windowLog.error("open external failed", { url, error });
			});
		}
	});

	return mainWindow;
}

export async function loadMainWindow(win: BrowserWindow): Promise<void> {
	if (win.isDestroyed()) return;
	const windowLog = getAppLogger("window");
	const rendererPath = join(resDir, "renderer/index.html");
	const startedAt = Date.now();
	try {
		if (devServerUrl) {
			await win.loadURL(devServerUrl);
		} else {
			await win.loadFile(rendererPath);
		}
		windowLog.info("main-renderer-ready", { durationMs: Date.now() - startedAt });
		// E2E (TENGEN_E2E=1): skip auto DevTools so extra windows do not steal WebdriverIO focus.
		if (app.isPackaged || process.env.TENGEN_E2E === "1" || win.isDestroyed()) return;
		win.webContents.openDevTools({ mode: "detach", activate: true });
		windowLog.info("open-devtools", { opened: win.webContents.isDevToolsOpened() });
	} catch (error) {
		windowLog.error(devServerUrl ? "loadURL failed" : "loadFile failed", error);
	}
}

/**
 * Show a BrowserWindow, with a Windows STARTUPINFO workaround.
 *
 * If the process was started with STARTF_USESHOWWINDOW + SW_HIDE (older
 * windows-launcher used HideWindow:true), Windows ignores the first
 * ShowWindow nCmdShow and forces hide. Electron still emits "show", but
 * the HWND has WS_VISIBLE cleared. A second show makes it actually visible.
 * Harmless when the launcher no longer sets HideWindow.
 */
export function revealMainWindow(win: BrowserWindow): void {
	if (win.isDestroyed()) return;
	win.show();
	if (process.platform === "win32" && !win.isDestroyed()) {
		win.show();
	}
}

export function showMainWindow(): BrowserWindow {
	if (!mainWindow || mainWindow.isDestroyed()) {
		const win = createWindow();
		win.once("ready-to-show", () => {
			if (win.isDestroyed()) return;
			revealMainWindow(win);
			win.focus();
		});
		void loadMainWindow(win);
		return win;
	}

	// macOS 上仅靠 BrowserWindow.focus() 无法将后台应用带到前台，
	// 必须先通过 app.focus() 让应用成为活动应用。
	if (isMac) {
		app.focus({ steal: true });
	}

	if (mainWindow.isMinimized()) {
		mainWindow.restore();
	}
	revealMainWindow(mainWindow);
	mainWindow.focus();
	return mainWindow;
}
