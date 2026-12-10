import { type IpcMainInvokeEvent, ipcMain, type WebContents } from "electron";
import { OCR_ENGINE_CHANNELS } from "../../preload/apis/ocr-engine.js";
import type { AssetPackManager } from "../asset-packs/pack-manager.js";
import { getOcrEngineManager } from "../ocr/ocr-engine.js";

type OcrEngineAccess = Pick<AssetPackManager, "getState" | "install" | "cancelInstall" | "remove" | "onStateChange">;

/**
 * 设置页的 OCR 引擎安装入口。引擎状态由主进程共享的管理器持有（OCR provider 注册也订阅它），
 * 这里只做主窗口顶层 frame 的鉴权与转发；拆除时不释放共享管理器。
 */
export function registerOcrEngineIpc(
	webContents: WebContents,
	engine: OcrEngineAccess = getOcrEngineManager(),
): () => void {
	const assertAuthorizedSender = (event: IpcMainInvokeEvent): void => {
		if (
			event.sender.id !== webContents.id ||
			event.senderFrame === null ||
			event.senderFrame !== event.senderFrame.top
		)
			throw new Error("Unauthorized OCR engine sender");
	};
	const unsubscribe = engine.onStateChange((state) => {
		if (!webContents.isDestroyed()) webContents.send(OCR_ENGINE_CHANNELS.STATE_CHANGED, state);
	});

	// 忽略 Renderer 传入的任何参数：下载地址、校验值与安装目录只来自主进程清单。
	ipcMain.handle(OCR_ENGINE_CHANNELS.GET_STATE, (event) => {
		assertAuthorizedSender(event);
		return engine.getState();
	});
	ipcMain.handle(OCR_ENGINE_CHANNELS.INSTALL, (event) => {
		assertAuthorizedSender(event);
		return engine.install();
	});
	ipcMain.handle(OCR_ENGINE_CHANNELS.CANCEL_INSTALL, (event) => {
		assertAuthorizedSender(event);
		return engine.cancelInstall();
	});
	ipcMain.handle(OCR_ENGINE_CHANNELS.REMOVE, (event) => {
		assertAuthorizedSender(event);
		return engine.remove();
	});

	return () => {
		unsubscribe();
		for (const channel of Object.values(OCR_ENGINE_CHANNELS)) {
			if (channel !== OCR_ENGINE_CHANNELS.STATE_CHANGED) ipcMain.removeHandler(channel);
		}
	};
}
