import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { getTengenHomePath } from "@tengen/action-rpc";
import { OCR_ENGINE_MISSING_CODE } from "../../shared/ocr-runner-protocol.js";
import {
	type AssetPack,
	type AssetPackDownloadTimeouts,
	type AssetPackFetch,
	inspectAssetPackDirectory,
} from "../asset-packs/pack-installer.js";
import { AssetPackManager } from "../asset-packs/pack-manager.js";
import { getAppLogger } from "../logger.js";
import ocrEngineManifest from "./engine-manifest.json";

/** 已发布 OCR 引擎目录内的安装记录。 */
export const OCR_ENGINE_INSTALL_RECORD = ".tengen-ocr-engine.json";

export interface OcrEngineDefinition extends AssetPack {
	/** onnxruntime-web 的 wasm 与 JS 胶水必须和打进 OCR runner 的 JS 版本一致。 */
	readonly onnxruntimeWebVersion: string;
}

/**
 * PP-OCRv5 识别模型与 onnxruntime-web 的 wasm 运行时（ADR-0176）。不随安装包分发，
 * 用户在设置中下载后才提供 OCR；文件来自 jsDelivr / npmmirror 的上游公共镜像。
 */
export const PP_OCRV5_ENGINE: OcrEngineDefinition = {
	id: ocrEngineManifest.id,
	onnxruntimeWebVersion: ocrEngineManifest.onnxruntimeWebVersion,
	files: ocrEngineManifest.files,
};

/** 安装在 Tengen 用户目录，与应用版本无关；升级应用后同 ID 引擎直接复用。 */
export function resolveOcrEngineRoot(): string {
	return join(getTengenHomePath(), "ocr-engine");
}

export interface OcrEngineManagerOptions {
	root?: string;
	engine?: OcrEngineDefinition;
	fetch?: AssetPackFetch;
	timeouts?: AssetPackDownloadTimeouts;
	now?: () => number;
	onInstallFailed?: (error: unknown) => void;
}

export function createOcrEngineManager(options: OcrEngineManagerOptions = {}): AssetPackManager {
	return new AssetPackManager({
		supported: true,
		slots: [
			{
				pack: options.engine ?? PP_OCRV5_ENGINE,
				root: options.root ?? resolveOcrEngineRoot(),
				recordFileName: OCR_ENGINE_INSTALL_RECORD,
			},
		],
		fetch: options.fetch,
		timeouts: options.timeouts,
		now: options.now,
		onInstallFailed: options.onInstallFailed,
	});
}

let sharedManager: AssetPackManager | undefined;

/** 主进程内唯一的 OCR 引擎状态所有者：设置页 IPC 与 OCR provider 注册共用同一实例。 */
export function getOcrEngineManager(): AssetPackManager {
	sharedManager ??= createOcrEngineManager({
		onInstallFailed: (error) => getAppLogger("ocr").warn("OCR engine installation failed", { error }),
	});
	return sharedManager;
}

/** 只读检查：引擎已完整安装时返回其目录，否则返回 null。可在 `--ocr-*` CLI 进程中使用。 */
export async function resolveInstalledOcrEngineDirectory(
	root = resolveOcrEngineRoot(),
	engine: OcrEngineDefinition = PP_OCRV5_ENGINE,
): Promise<string | null> {
	const directory = join(root, engine.id);
	return (await inspectAssetPackDirectory(engine, directory, OCR_ENGINE_INSTALL_RECORD)) === "ready"
		? directory
		: null;
}

/** OCR runner 以该 URL 为前缀加载 wasm 与模型；目录 URL 必须以 `/` 结尾才能按相对路径拼接。 */
export function ocrEngineBaseUrl(directory: string): string {
	return pathToFileURL(directory.endsWith(sep) ? directory : `${directory}${sep}`).href;
}

export class OcrEngineMissingError extends Error {
	readonly code = OCR_ENGINE_MISSING_CODE;

	constructor() {
		super(OCR_ENGINE_MISSING_CODE);
		this.name = "OcrEngineMissingError";
	}
}
