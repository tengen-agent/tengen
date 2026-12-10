import type { OcrEngineState } from "@preload/api";
import {
	DownloadablePackControls,
	type DownloadablePackLabels,
	formatPackSize,
} from "@shared/components/DownloadablePackControls";
import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import { SettingRow, SettingSection } from "@tengen-agent/theme-ui/settings";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

const OCR_ENGINE_SECTION = { id: "environment-ocr-engine" } as const;

function downloadingFrom(state: OcrEngineState): OcrEngineState {
	return { supported: state.supported, totalBytes: state.totalBytes, phase: "downloading", downloadedBytes: 0 };
}

/**
 * OCR 引擎的安装状态与显式操作。挂载时只读取本地状态；只有 install 会让主进程联网下载。
 */
function useOcrEngine(): {
	state: OcrEngineState | null;
	actionFailed: boolean;
	install: () => void;
	cancel: () => void;
	remove: () => void;
} {
	const [state, setState] = useState<OcrEngineState | null>(null);
	const [actionFailed, setActionFailed] = useState(false);
	const pendingStart = useRef<AbortController | null>(null);

	useEffect(() => {
		let initialStateIsCurrent = true;
		const api = window.tengen.ocrEngine;
		const unsubscribe = api.onStateChange((next) => {
			initialStateIsCurrent = false;
			setState(next);
		});
		void api.getState().then(
			(next) => {
				if (initialStateIsCurrent) setState(next);
			},
			() => {
				if (initialStateIsCurrent) setActionFailed(true);
			},
		);
		return () => {
			initialStateIsCurrent = false;
			pendingStart.current?.abort();
			pendingStart.current = null;
			unsubscribe();
		};
	}, []);

	const run = (operation: () => Promise<OcrEngineState>): void => {
		setActionFailed(false);
		void operation().then(setState, () => {
			setActionFailed(true);
			void window.tengen.ocrEngine.getState().then(setState, () => undefined);
		});
	};

	return {
		state,
		actionFailed,
		install: () => {
			if (pendingStart.current) return;
			const controller = new AbortController();
			pendingStart.current = controller;
			setActionFailed(false);
			setState((current) => (current ? downloadingFrom(current) : current));
			void waitForCommittedPaint({ signal: controller.signal }).then(() => {
				if (controller.signal.aborted) return;
				pendingStart.current = null;
				run(() => window.tengen.ocrEngine.install());
			});
		},
		cancel: () => {
			pendingStart.current?.abort();
			pendingStart.current = null;
			run(() => window.tengen.ocrEngine.cancelInstall());
		},
		remove: () => run(() => window.tengen.ocrEngine.remove()),
	};
}

/**
 * 设置 → 环境 中的「OCR 引擎」区段（ADR-0176）。引擎默认不随安装包分发；下载前 Agent 不提供
 * 图片文字识别，下载后纯文本模型读到的图片与扫描 PDF 会先在本机转成文字。
 */
export function OcrEngineSettings(): JSX.Element | null {
	const { t } = useTranslation("settings");
	const engine = useOcrEngine();
	const state = engine.state;
	if (state && !state.supported) return null;

	const labels: DownloadablePackLabels = {
		downloading: (downloaded, total) => t("ocrEngine.states.downloading", { downloaded, total }),
		ready: t("ocrEngine.states.ready"),
		failed: t("ocrEngine.states.failed"),
		notInstalled: t("ocrEngine.states.notInstalled"),
		damaged: t("ocrEngine.states.damaged"),
		unsupported: t("ocrEngine.states.unsupported"),
		errors: {
			network: t("ocrEngine.errors.network"),
			timeout: t("ocrEngine.errors.timeout"),
			integrity: t("ocrEngine.errors.integrity"),
			storage: t("ocrEngine.errors.storage"),
		},
		download: t("ocrEngine.actions.download"),
		redownload: t("ocrEngine.actions.redownload"),
		cancel: t("ocrEngine.actions.cancel"),
		retry: t("ocrEngine.actions.retry"),
		remove: t("ocrEngine.actions.remove"),
		progress: t("ocrEngine.progressLabel"),
	};

	return (
		<div className="mx-auto w-full max-w-[680px] px-8 pb-4">
			<SettingSection section={OCR_ENGINE_SECTION} title={t("ocrEngine.section")}>
				<SettingRow
					title={t("ocrEngine.title")}
					description={state ? t("ocrEngine.description", { size: formatPackSize(state.totalBytes) }) : undefined}
					border={false}
				>
					{state ? (
						<DownloadablePackControls
							state={state}
							labels={labels}
							onInstall={engine.install}
							onCancel={engine.cancel}
							onRemove={engine.remove}
						/>
					) : !engine.actionFailed ? (
						<span role="status" className="text-[12px] text-muted-foreground">{t("ocrEngine.states.loading")}</span>
					) : null}
				</SettingRow>
				{engine.actionFailed ? (
					<p role="alert" className="border-t border-border px-4 py-2 text-[12px] text-destructive">
						{t("ocrEngine.errors.action")}
					</p>
				) : null}
			</SettingSection>
		</div>
	);
}
