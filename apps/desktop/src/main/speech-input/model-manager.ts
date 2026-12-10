import { join } from "node:path";
import type { SpeechInputStatus, SpeechModelState } from "../../preload/api-types/speech-input.js";
import type { AssetPackDownloadTimeouts, AssetPackFetch } from "../asset-packs/pack-installer.js";
import { AssetPackManager, type AssetPackSetState } from "../asset-packs/pack-manager.js";
import {
	SPEECH_ENGINE_INSTALL_RECORD,
	SPEECH_MODEL_INSTALL_RECORD,
	type SpeechEngineDefinition,
	type SpeechModelDefinition,
	WINDOWS_SHERPA_ENGINE,
	WINDOWS_ZIPFORMER_MODEL,
} from "./model-catalog.js";

export interface SpeechModelManagerOptions {
	platform?: NodeJS.Platform;
	arch?: string;
	enabled?: boolean;
	/** 用户数据目录下的模型根目录，例如 `~/.tengen/speech-models`。 */
	modelRoot: string;
	/** 用户数据目录下的引擎根目录；缺省为模型根目录的同级 `speech-engine`。 */
	engineRoot?: string;
	model?: SpeechModelDefinition;
	engine?: SpeechEngineDefinition;
	fetch?: AssetPackFetch;
	timeouts?: AssetPackDownloadTimeouts;
	now?: () => number;
	onInstallFailed?: (error: unknown) => void;
}

/**
 * 离线语音能力的状态所有者。用户看到的是一个「离线语音模型」，磁盘上是两个独立的资源包：
 * Sherpa-ONNX 原生引擎与识别模型，两者都就绪才可录音（ADR-0175）。引擎在前安装：
 * 它更小，且没有引擎时模型无法使用。
 *
 * 只有 {@link install} 会访问网络，且只下载缺失或损坏的组件；状态查询只读本地文件。
 */
export class SpeechModelManager {
	private readonly enabled: boolean;
	private readonly model: SpeechModelDefinition;
	private readonly engine: SpeechEngineDefinition;
	private readonly packs: AssetPackManager;
	private pendingInstall: { source: Promise<AssetPackSetState>; mapped: Promise<SpeechModelState> } | null = null;

	constructor(options: SpeechModelManagerOptions) {
		const platform = options.platform ?? process.platform;
		const arch = options.arch ?? process.arch;
		this.enabled = options.enabled ?? true;
		this.model = options.model ?? WINDOWS_ZIPFORMER_MODEL;
		this.engine = options.engine ?? WINDOWS_SHERPA_ENGINE;
		this.packs = new AssetPackManager({
			supported: this.enabled && platform === "win32" && arch === "x64",
			slots: [
				{
					pack: this.engine,
					root: options.engineRoot ?? join(options.modelRoot, "..", "speech-engine"),
					recordFileName: SPEECH_ENGINE_INSTALL_RECORD,
				},
				{ pack: this.model, root: options.modelRoot, recordFileName: SPEECH_MODEL_INSTALL_RECORD },
			],
			fetch: options.fetch,
			timeouts: options.timeouts,
			now: options.now,
			onInstallFailed: options.onInstallFailed,
		});
	}

	get supported(): boolean {
		return this.packs.supported;
	}

	get modelDirectory(): string {
		return this.packs.directoryOf(this.model);
	}

	/** 识别宿主加载的原生模块路径。 */
	get engineEntry(): string {
		return join(this.packs.directoryOf(this.engine), this.engine.entry);
	}

	onStateChange(listener: (state: SpeechModelState) => void): () => void {
		return this.packs.onStateChange((state) => listener(this.modelState(state)));
	}

	async getStatus(): Promise<SpeechInputStatus> {
		if (!this.enabled) return this.inputStatus("unsupported");
		if (!this.supported) return this.inputStatus("unsupported", "unsupported-platform");

		const disk = await this.packs.inspect();
		if (disk === "ready") return this.inputStatus("ready");
		return this.inputStatus("unavailable", disk === "invalid" ? "model-invalid" : "model-missing");
	}

	async getModelState(): Promise<SpeechModelState> {
		return this.modelState(await this.packs.getState());
	}

	/** 显式安装；重复调用复用进行中的任务（返回同一个 Promise），已就绪时不访问网络。 */
	install(): Promise<SpeechModelState> {
		const source = this.packs.install();
		if (this.pendingInstall?.source !== source) {
			this.pendingInstall = { source, mapped: source.then((state) => this.modelState(state)) };
		}
		return this.pendingInstall.mapped;
	}

	/** 取消进行中的安装；状态回到未安装或原来的就绪状态，不记为失败。 */
	async cancelInstall(): Promise<SpeechModelState> {
		return this.modelState(await this.packs.cancelInstall());
	}

	/** 移除已安装的引擎与模型。调用方必须先释放正在使用它们的识别宿主。 */
	async remove(): Promise<SpeechModelState> {
		return this.modelState(await this.packs.remove());
	}

	dispose(): void {
		this.packs.dispose();
	}

	private modelState(state: AssetPackSetState): SpeechModelState {
		return { ...state, modelId: this.model.id };
	}

	private inputStatus(
		phase: SpeechInputStatus["phase"],
		errorCode?: SpeechInputStatus["errorCode"],
	): SpeechInputStatus {
		return {
			supported: this.supported,
			phase,
			modelId: this.model.id,
			...(errorCode ? { errorCode } : {}),
		};
	}
}
