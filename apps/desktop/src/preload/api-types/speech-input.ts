export type SpeechInputPhase = "unsupported" | "unavailable" | "ready" | "loading" | "listening" | "stopping" | "error";

export type SpeechInputErrorCode =
	| "unsupported-platform"
	| "model-missing"
	| "model-invalid"
	| "recognizer-start-failed"
	| "recognizer-failed";

export interface SpeechInputStatus {
	supported: boolean;
	phase: SpeechInputPhase;
	modelId: string;
	errorCode?: SpeechInputErrorCode;
}

/**
 * 离线语音模型的安装状态，与录音/转写的 {@link SpeechInputStatus} 相互独立。
 *
 * - `not-installed`：用户目录中没有可用模型；`damaged` 为 true 时表示存在文件但损坏或与当前清单不匹配。
 * - `downloading`：主进程正在下载，`downloadedBytes / totalBytes` 为进度。
 * - `failed`：最近一次下载失败，磁盘上没有被写入半成品；可直接重试。
 * - 取消下载不产生独立状态，而是回到 `not-installed` 或原来的 `ready`。
 */
export type SpeechModelPhase = "unsupported" | "not-installed" | "downloading" | "ready" | "failed";

export type SpeechModelInstallErrorCode = "network" | "timeout" | "integrity" | "storage";

export interface SpeechModelState {
	supported: boolean;
	phase: SpeechModelPhase;
	modelId: string;
	/** 清单中全部模型文件的原始字节数。 */
	totalBytes: number;
	downloadedBytes?: number;
	damaged?: boolean;
	errorCode?: SpeechModelInstallErrorCode;
}

export type SpeechInputEvent =
	| { type: "status"; status: SpeechInputStatus }
	| { type: "model"; state: SpeechModelState }
	| { type: "partial"; sessionId: string; text: string }
	| { type: "final"; sessionId: string; text: string }
	| { type: "error"; sessionId?: string; code: SpeechInputErrorCode };

export interface DesktopSpeechInputApi {
	getStatus(): Promise<SpeechInputStatus>;
	start(): Promise<{ sessionId: string }>;
	pushAudio(sessionId: string, samples: Float32Array): void;
	stop(sessionId: string): Promise<void>;
	cancel(sessionId: string): Promise<void>;
	/** 只读取本地安装状态，不访问网络。 */
	getModelState(): Promise<SpeechModelState>;
	/**
	 * 显式开始下载并安装清单中的模型；下载源与目标目录由主进程决定。
	 * 同一时刻只有一个安装任务，重复调用会复用进行中的任务。
	 * Promise 在本次安装结束（就绪、失败或取消）后以最终状态完成，进度通过 `model` 事件推送。
	 */
	installModel(): Promise<SpeechModelState>;
	cancelModelInstall(): Promise<SpeechModelState>;
	/** 先结束录音并释放识别宿主，再移除已安装模型。 */
	removeModel(): Promise<SpeechModelState>;
	onEvent(handler: (event: SpeechInputEvent) => void): () => void;
}
