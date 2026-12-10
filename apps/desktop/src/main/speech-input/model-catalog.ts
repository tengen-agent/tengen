import type { AssetPack, AssetPackFile } from "../asset-packs/pack-installer.js";
import speechEngineManifest from "./engine-manifest.json";
import speechModelManifest from "./model-manifest.json";

/** 已发布模型目录内的安装记录；只有与当前清单逐项一致时，目录才被视为可用模型。 */
export const SPEECH_MODEL_INSTALL_RECORD = ".tengen-speech-model.json";

export type SpeechModelFileName = "encoder.int8.onnx" | "decoder.onnx" | "joiner.int8.onnx" | "tokens.txt";

export interface SpeechModelFile extends AssetPackFile {
	readonly name: SpeechModelFileName;
}

export interface SpeechModelDefinition extends AssetPack {
	readonly sampleRate: number;
	readonly totalBytes: number;
	readonly files: readonly SpeechModelFile[];
}

const MODEL_FILE_NAMES = new Set<SpeechModelFileName>([
	"encoder.int8.onnx",
	"decoder.onnx",
	"joiner.int8.onnx",
	"tokens.txt",
]);

function parseModelFileName(value: string): SpeechModelFileName {
	if (!MODEL_FILE_NAMES.has(value as SpeechModelFileName)) throw new Error(`Unsupported speech model file: ${value}`);
	return value as SpeechModelFileName;
}

const files: SpeechModelFile[] = speechModelManifest.files.map(({ name, size, sha256, url }) => ({
	name: parseModelFileName(name),
	size,
	sha256,
	urls: [url],
}));

export const WINDOWS_ZIPFORMER_MODEL: SpeechModelDefinition = {
	id: speechModelManifest.id,
	sampleRate: speechModelManifest.sampleRate,
	totalBytes: files.reduce((total, file) => total + file.size, 0),
	files,
};

/** 已发布引擎目录内的安装记录。 */
export const SPEECH_ENGINE_INSTALL_RECORD = ".tengen-speech-engine.json";

export interface SpeechEngineDefinition extends AssetPack {
	/** 识别宿主 `require` 的原生模块；同目录的 DLL 由 Windows 按模块所在目录解析。 */
	readonly entry: string;
	readonly totalBytes: number;
}

/**
 * Sherpa-ONNX 的 Windows x64 原生引擎（npm `sherpa-onnx-win-x64`），不再随安装包分发，
 * 与模型一起按需下载（ADR-0175）。文件从 jsDelivr 的 npm 镜像逐个下载并校验。
 */
export const WINDOWS_SHERPA_ENGINE: SpeechEngineDefinition = {
	id: speechEngineManifest.id,
	entry: speechEngineManifest.entry,
	totalBytes: speechEngineManifest.files.reduce((total, file) => total + file.size, 0),
	files: speechEngineManifest.files,
};

export interface SpeechModelPaths {
	encoder: string;
	decoder: string;
	joiner: string;
	tokens: string;
}

export function resolveSpeechModelPaths(modelDirectory: string): SpeechModelPaths {
	return {
		encoder: `${modelDirectory}/encoder.int8.onnx`,
		decoder: `${modelDirectory}/decoder.onnx`,
		joiner: `${modelDirectory}/joiner.int8.onnx`,
		tokens: `${modelDirectory}/tokens.txt`,
	};
}
