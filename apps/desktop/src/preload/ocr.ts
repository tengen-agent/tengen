import { contextBridge, ipcRenderer } from "electron";

import { OCR_RUNNER_CHANNELS, type OcrBridge, type OcrStartPayload } from "../shared/ocr-runner-protocol.js";

const bridge: OcrBridge = {
	notifyReady: (sessionId) => ipcRenderer.send(OCR_RUNNER_CHANNELS.READY, { sessionId }),
	onStart: (handler) => {
		ipcRenderer.once(OCR_RUNNER_CHANNELS.START, (_event, payload: OcrStartPayload) => handler(payload));
	},
	reportProgress: (sessionId, event) => ipcRenderer.send(OCR_RUNNER_CHANNELS.PROGRESS, { sessionId, event }),
	reportDone: (sessionId, result) => ipcRenderer.send(OCR_RUNNER_CHANNELS.DONE, { sessionId, result }),
	reportError: (sessionId, code, message) => ipcRenderer.send(OCR_RUNNER_CHANNELS.ERROR, { sessionId, code, message }),
};

contextBridge.exposeInMainWorld("__tengenOcr", bridge);
