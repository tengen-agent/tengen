import type { View } from "electron";
import { getElectronModule } from "./electron-runtime.js";

export interface BackingWindowLike {
	isDestroyed(): boolean;
	getContentSize(): [number, number] | number[];
	setContentSize(width: number, height: number): void;
	destroy(): void;
	readonly contentView: {
		readonly children: readonly View[];
		addChildView(view: View): void;
		removeChildView(view: View): void;
	};
}

export interface BrowserBackingHostOptions {
	createWindow?: (size: { width: number; height: number }) => BackingWindowLike;
}

const MIN_BACKING_WIDTH = 1024;
const MIN_BACKING_HEIGHT = 768;

function createDefaultBackingWindow(size: { width: number; height: number }): BackingWindowLike {
	const { BrowserWindow } = getElectronModule();
	const isWindows = process.platform === "win32";
	const win = new BrowserWindow({
		show: false,
		skipTaskbar: true,
		focusable: false,
		frame: false,
		hasShadow: false,
		...(isWindows ? { x: -32000, y: -32000, opacity: 0 } : {}),
		width: Math.max(MIN_BACKING_WIDTH, size.width),
		height: Math.max(MIN_BACKING_HEIGHT, size.height),
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			backgroundThrottling: false,
		},
	});
	// Windows DWM 不为未展示（show: false）的 HWND 分配合成器帧，会导致停放态页面
	// capturePage() 返回空图且 CDP Page.captureScreenshot 挂起。通过 0 透明度 + 离屏坐标
	// + 禁用焦点/鼠标穿透 + showInactive() 激活合成器，同时对用户完全不可见且不抢焦点。
	if (isWindows) {
		win.setIgnoreMouseEvents(true);
		win.showInactive();
	}
	return win;
}

/**
 * 离屏保活宿主：用一个懒创建、不可见的沙盒 BrowserWindow 承载所有隐藏态浏览器页面。
 *
 * 如果把 WebContentsView 从主窗口移除后直接悬空，Chromium 会断开其渲染与输入挂点，
 * 导致后台截图超时、冻结帧抓空或 Agent 后台点击失效。挂入此不可见窗口既不展示任何
 * 系统窗口/任务栏项，又能让所有隐藏页面保持完整的渲染和输入能力；当最后一个停放页
 * 离开时自动销毁窗口，零闲置资源占用。
 */
export class BrowserBackingHost {
	private window: BackingWindowLike | null = null;
	private readonly surfaces = new Set<View>();
	private readonly createWindow: (size: { width: number; height: number }) => BackingWindowLike;

	constructor(options: BrowserBackingHostOptions = {}) {
		this.createWindow = options.createWindow ?? createDefaultBackingWindow;
	}

	attach(surface: View, size: { width: number; height: number }): BackingWindowLike {
		let win = this.window;
		if (!win || win.isDestroyed()) {
			win = this.createWindow(size);
			this.window = win;
		}
		const [width = 0, height = 0] = win.getContentSize();
		if (width < size.width || height < size.height) {
			win.setContentSize(Math.max(width, size.width), Math.max(height, size.height));
		}
		if (!win.contentView.children.includes(surface)) {
			win.contentView.addChildView(surface);
		}
		this.surfaces.add(surface);
		return win;
	}

	detach(surface: View): void {
		const win = this.window;
		if (win && !win.isDestroyed() && win.contentView.children.includes(surface)) {
			win.contentView.removeChildView(surface);
		}
		this.surfaces.delete(surface);
		if (this.surfaces.size === 0) {
			this.window = null;
			if (win && !win.isDestroyed()) win.destroy();
		}
	}

	dispose(): void {
		const win = this.window;
		this.window = null;
		this.surfaces.clear();
		if (win && !win.isDestroyed()) win.destroy();
	}

	get parkedCount(): number {
		return this.surfaces.size;
	}
}
