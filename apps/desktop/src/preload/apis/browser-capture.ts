import type { IpcRenderer } from "electron";
import type { BrowserCaptureApi } from "../../shared/browser-capture.js";

export function createBrowserCaptureApi(ipc: IpcRenderer): { browserCapture: BrowserCaptureApi } {
	return {
		browserCapture: {
			inspect: (target, point) => ipc.invoke("tengen:browser-capture:inspect", target, point),
			capture: (target, url) => ipc.invoke("tengen:browser-capture:capture", target, url),
			scroll: (target, delta) => ipc.invoke("tengen:browser-capture:scroll", target, delta),
		},
	};
}
