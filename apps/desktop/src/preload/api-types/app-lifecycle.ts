import type { AppMenuAction } from "../../shared/app-menu-ipc.js";

export type { AppMenuAction };

export interface DesktopAppLifecycleApi {
	reportRendererBootPainted(): void;
	reportRendererContentPainted(): void;
	whenReady(): Promise<void>;
	/** 订阅 macOS 系统应用菜单发出的动作（关于 / 检查更新）。返回取消订阅函数。 */
	onMenuAction(handler: (action: AppMenuAction) => void): () => void;
}
