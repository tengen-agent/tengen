import type { IpcRenderer } from "electron";
import type { DesktopApi } from "../api.js";
import { onIpcEvent } from "./helper.js";

export const OCR_ENGINE_CHANNELS = {
	GET_STATE: "tengen:ocr-engine:get-state",
	INSTALL: "tengen:ocr-engine:install",
	CANCEL_INSTALL: "tengen:ocr-engine:cancel-install",
	REMOVE: "tengen:ocr-engine:remove",
	STATE_CHANGED: "tengen:ocr-engine:state-changed",
} as const;

export function createOcrEngineApi(ipc: IpcRenderer): Pick<DesktopApi, "ocrEngine"> {
	return {
		ocrEngine: {
			// 通道刻意不携带参数：下载地址、校验值与安装目录只由主进程清单决定。
			getState: () => ipc.invoke(OCR_ENGINE_CHANNELS.GET_STATE),
			install: () => ipc.invoke(OCR_ENGINE_CHANNELS.INSTALL),
			cancelInstall: () => ipc.invoke(OCR_ENGINE_CHANNELS.CANCEL_INSTALL),
			remove: () => ipc.invoke(OCR_ENGINE_CHANNELS.REMOVE),
			onStateChange: (handler) => onIpcEvent(ipc, OCR_ENGINE_CHANNELS.STATE_CHANGED, handler),
		},
	};
}
