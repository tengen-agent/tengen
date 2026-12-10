import { type IpcRenderer, webFrame } from "electron";
import type { DesktopApi } from "../api.js";
import { onIpcEvent } from "./helper.js";

const GET_CHANNEL = "tengen:ui-zoom:get";
const SET_CHANNEL = "tengen:ui-zoom:set";
const TITLEBAR_CENTER_CHANNEL = "tengen:ui-zoom:titlebar-center";
const CHANGED_CHANNEL = "tengen:ui-zoom:changed";
const HUD_CHANNEL = "tengen:ui-zoom:hud";

export function createUiZoomApi(ipc: IpcRenderer): Pick<DesktopApi, "uiZoom"> {
	return {
		uiZoom: {
			get: () => ipc.invoke(GET_CHANNEL) as Promise<number>,
			set: (factor: number) => ipc.invoke(SET_CHANNEL, factor) as Promise<number>,
			// 读写的是渲染进程自己的真实缩放：主进程 webContents.getZoomFactor() 在窗口隐藏后重新显示时
			// 会返回陈旧值，没法据此判断画面到底是不是目标比例。
			getActualZoom: () => webFrame.getZoomFactor(),
			applyZoom: (factor: number) => webFrame.setZoomFactor(factor),
			reportTitlebarCenter: (centerCssPx: number) => ipc.send(TITLEBAR_CENTER_CHANNEL, centerCssPx),
			onChanged: (handler) => onIpcEvent<number>(ipc, CHANGED_CHANNEL, handler),
			onShortcutZoom: (handler) => onIpcEvent<number>(ipc, HUD_CHANNEL, handler),
		},
	};
}
