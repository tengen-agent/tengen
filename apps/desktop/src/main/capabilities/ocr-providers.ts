import { BrowserWindow } from "electron";
import { PLUGIN_OCR_CHANNELS } from "../../shared/plugin-ipc.js";
import { readAgentSettingsDocument } from "../agent-settings/settings-document-store.js";
import type { AssetPackSetState } from "../asset-packs/pack-manager.js";
import { getAppLogger } from "../logger.js";
import { getOcrEngineManager } from "../ocr/ocr-engine.js";
import { OcrProviderRegistry } from "../ocr/ocr-provider-registry.js";
import { OcrService } from "../ocr/ocr-service.js";
import { createPpOcrV5Provider } from "../ocr/ppocrv5-provider.js";

const log = getAppLogger("ocr");

let desktopOcrRegistry: OcrProviderRegistry | undefined;
let desktopOcrService: OcrService | undefined;

export interface DesktopOcrEngineSource {
	getState(): Promise<AssetPackSetState>;
	onStateChange(listener: (state: AssetPackSetState) => void): () => void;
}

/**
 * 注册桌面端 OCR 服务。内置 PP-OCRv5 只在用户下载 OCR 引擎后注册（ADR-0176）：
 * 未安装时没有内置 provider，模型输入投影按 ADR-0171 用占位文字说明。
 */
export function registerDesktopOcrProviders(engine: DesktopOcrEngineSource = getOcrEngineManager()): {
	dispose(): void;
} {
	if (desktopOcrRegistry) throw new Error("Desktop OCR providers are already registered");
	const registry = new OcrProviderRegistry();
	desktopOcrRegistry = registry;
	desktopOcrService = new OcrService({
		registry,
		readConfiguration: () => readAgentSettingsDocument().ocr,
	});
	const changeRegistration = registry.onProvidersChanged(() => {
		for (const window of BrowserWindow.getAllWindows()) {
			if (!window.isDestroyed()) window.webContents.send(PLUGIN_OCR_CHANNELS.CHANGED);
		}
	});
	let registration: { dispose(): void } | undefined;
	const apply = ({ phase }: AssetPackSetState): void => {
		if (phase === "ready") registration ??= registry.registerProvider(createPpOcrV5Provider());
		else {
			registration?.dispose();
			registration = undefined;
		}
	};
	let initialStateIsCurrent = true;
	const unsubscribe = engine.onStateChange((state) => {
		initialStateIsCurrent = false;
		apply(state);
	});
	void engine.getState().then(
		(state) => {
			if (initialStateIsCurrent) apply(state);
		},
		(error: unknown) => log.warn("failed to read OCR engine state", { error }),
	);
	return {
		dispose: () => {
			initialStateIsCurrent = false;
			unsubscribe();
			changeRegistration.dispose();
			registry.dispose();
			if (desktopOcrRegistry === registry) desktopOcrRegistry = undefined;
			desktopOcrService = undefined;
		},
	};
}

export function getDesktopOcrService(): OcrService {
	if (!desktopOcrService) throw new Error("Desktop OCR service is not initialized");
	return desktopOcrService;
}

export function getDesktopOcrProviderRegistry(): OcrProviderRegistry {
	if (!desktopOcrRegistry) throw new Error("Desktop OCR providers are not initialized");
	return desktopOcrRegistry;
}
