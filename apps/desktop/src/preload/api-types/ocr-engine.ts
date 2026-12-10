/**
 * 按需下载的 OCR 引擎（PP-OCRv5 模型 + onnxruntime-web wasm）的安装状态（ADR-0176）。
 *
 * - `not-installed`：未安装；`damaged` 为 true 表示存在文件但损坏或与当前版本不匹配。
 * - `downloading`：主进程正在下载，`downloadedBytes / totalBytes` 为进度。
 * - `failed`：最近一次下载失败，磁盘上没有被写入半成品；可直接重试。
 * - 取消下载不产生独立状态，而是回到 `not-installed` 或原来的 `ready`。
 */
export type OcrEnginePhase = "unsupported" | "not-installed" | "downloading" | "ready" | "failed";

export type OcrEngineInstallErrorCode = "network" | "timeout" | "integrity" | "storage";

export interface OcrEngineState {
	supported: boolean;
	phase: OcrEnginePhase;
	totalBytes: number;
	downloadedBytes?: number;
	damaged?: boolean;
	errorCode?: OcrEngineInstallErrorCode;
}

export interface DesktopOcrEngineApi {
	/** 只读取本地安装状态，不访问网络。 */
	getState(): Promise<OcrEngineState>;
	/** 显式下载并安装；下载源与目标目录由主进程清单决定，重复调用复用进行中的任务。 */
	install(): Promise<OcrEngineState>;
	cancelInstall(): Promise<OcrEngineState>;
	remove(): Promise<OcrEngineState>;
	onStateChange(handler: (state: OcrEngineState) => void): () => void;
}
