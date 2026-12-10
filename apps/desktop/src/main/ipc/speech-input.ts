import { type IpcMainEvent, type IpcMainInvokeEvent, ipcMain, type WebContents } from "electron";
import { SPEECH_INPUT_CHANNELS } from "../../preload/apis/speech-input.js";
import { SpeechInputService } from "../speech-input/speech-input-service.js";

const MAX_AUDIO_SAMPLES_PER_MESSAGE = 32_000;

export function registerSpeechInputIpc(webContents: WebContents): () => void {
	const service = new SpeechInputService({
		sendEvent: (event) => {
			if (!webContents.isDestroyed()) webContents.send(SPEECH_INPUT_CHANNELS.EVENT, event);
		},
	});
	const assertAuthorizedSender = (event: IpcMainEvent | IpcMainInvokeEvent): void => {
		if (
			event.sender.id !== webContents.id ||
			(event.senderFrame !== null && event.senderFrame !== event.senderFrame.top)
		)
			throw new Error("Unauthorized speech input sender");
	};

	ipcMain.handle(SPEECH_INPUT_CHANNELS.GET_STATUS, (event) => {
		assertAuthorizedSender(event);
		return service.getStatus();
	});
	ipcMain.handle(SPEECH_INPUT_CHANNELS.START, (event) => {
		assertAuthorizedSender(event);
		return service.start();
	});
	const handleAudio = (event: IpcMainEvent, sessionId: unknown, samples: unknown): void => {
		assertAuthorizedSender(event);
		if (
			typeof sessionId !== "string" ||
			!(samples instanceof Float32Array) ||
			samples.length > MAX_AUDIO_SAMPLES_PER_MESSAGE
		)
			return;
		service.pushAudio(sessionId, samples);
	};
	ipcMain.on(SPEECH_INPUT_CHANNELS.AUDIO, handleAudio);
	ipcMain.handle(SPEECH_INPUT_CHANNELS.STOP, (event, sessionId: unknown) => {
		assertAuthorizedSender(event);
		return typeof sessionId === "string" ? service.stop(sessionId) : undefined;
	});
	ipcMain.handle(SPEECH_INPUT_CHANNELS.CANCEL, (event, sessionId: unknown) => {
		assertAuthorizedSender(event);
		return typeof sessionId === "string" ? service.cancel(sessionId) : undefined;
	});
	// 模型通道忽略 Renderer 传入的任何参数：下载地址、校验值与安装目录只来自主进程清单。
	ipcMain.handle(SPEECH_INPUT_CHANNELS.GET_MODEL_STATE, (event) => {
		assertAuthorizedSender(event);
		return service.getModelState();
	});
	ipcMain.handle(SPEECH_INPUT_CHANNELS.INSTALL_MODEL, (event) => {
		assertAuthorizedSender(event);
		return service.installModel();
	});
	ipcMain.handle(SPEECH_INPUT_CHANNELS.CANCEL_MODEL_INSTALL, (event) => {
		assertAuthorizedSender(event);
		return service.cancelModelInstall();
	});
	ipcMain.handle(SPEECH_INPUT_CHANNELS.REMOVE_MODEL, (event) => {
		assertAuthorizedSender(event);
		return service.removeModel();
	});

	// IPC 注册后预热已安装的模型（只读本地文件，不联网、不申请麦克风）；未安装时不启动宿主。
	void service.preload();

	return () => {
		service.dispose();
		ipcMain.removeListener(SPEECH_INPUT_CHANNELS.AUDIO, handleAudio);
		for (const channel of Object.values(SPEECH_INPUT_CHANNELS)) {
			if (channel !== SPEECH_INPUT_CHANNELS.AUDIO && channel !== SPEECH_INPUT_CHANNELS.EVENT) {
				ipcMain.removeHandler(channel);
			}
		}
	};
}
