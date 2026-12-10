import type { SpeechInputErrorCode, SpeechInputStatus } from "@preload/api";
import { speechModelProgressPercent } from "@shared/components/SpeechModelControls";
import { useSpeechModel } from "@shared/hooks/useSpeechModel";
import { isWindows } from "@shared/lib/platform";
import { resolveSpeechButtonVisible, speechButtonVisibilityAtom } from "@shared/store/atoms";
import { useAtomValue } from "jotai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isSpeechInputBuildEnabled } from "@/shared/feature-flags";
import { MicrophonePcmCapture } from "../../services/microphone-pcm-capture";
import { clearSpeechText, focusInputEditor, replaceSpeechText } from "./editor/inputEditorHandle";
import type { SpeechInputModel } from "./types";

const INITIAL_STATUS: SpeechInputStatus = {
	supported: false,
	phase: "unsupported",
	modelId: "",
};

/** 模型缺失或损坏时，麦克风改为打开下载提示，而不是开始录音。 */
function needsModelDownload(status: SpeechInputStatus): boolean {
	return (
		status.phase === "unavailable" && (status.errorCode === "model-missing" || status.errorCode === "model-invalid")
	);
}

export function useSpeechInput(enabled: boolean): SpeechInputModel {
	const { t } = useTranslation("chat");
	const buildEnabled = isSpeechInputBuildEnabled();
	const speechEnabled = buildEnabled && isWindows;
	const [status, setStatus] = useState<SpeechInputStatus>(INITIAL_STATUS);
	const [promptOpen, setPromptOpen] = useState(false);
	const speechModel = useSpeechModel(speechEnabled);
	const buttonVisibility = useAtomValue(speechButtonVisibilityAtom);
	const captureRef = useRef<MicrophonePcmCapture | null>(null);
	const sessionIdRef = useRef<string | null>(null);
	const busyRef = useRef(false);

	useEffect(() => {
		if (!speechEnabled) return;
		let active = true;
		const unsubscribe = window.tengen.speechInput.onEvent((event) => {
			if (!active) return;
			if (event.type === "status") {
				setStatus(event.status);
				// 主进程在移除模型前会结束会话；此时本地也要立刻停止采集麦克风。
				if (event.status.phase === "unavailable" && sessionIdRef.current) {
					sessionIdRef.current = null;
					const capture = captureRef.current;
					captureRef.current = null;
					void capture?.stop();
					clearSpeechText();
				}
			}
			if (event.type === "partial") replaceSpeechText(event.text);
			if (event.type === "final" && event.text) {
				replaceSpeechText(event.text);
				clearSpeechText();
				focusInputEditor();
			}
			if (event.type === "error") {
				setStatus((current) => ({ ...current, phase: "error", errorCode: event.code }));
			}
		});
		void window.tengen.speechInput.getStatus().then((next) => {
			if (active) setStatus(next);
		});
		return () => {
			active = false;
			unsubscribe();
			void captureRef.current?.stop();
			if (sessionIdRef.current) void window.tengen.speechInput.cancel(sessionIdRef.current);
			clearSpeechText();
		};
	}, [speechEnabled]);

	const stop = useCallback(async (): Promise<void> => {
		const sessionId = sessionIdRef.current;
		sessionIdRef.current = null;
		const capture = captureRef.current;
		captureRef.current = null;
		await capture?.stop();
		if (sessionId) await window.tengen.speechInput.stop(sessionId);
		clearSpeechText();
	}, []);

	const toggle = useCallback(async (): Promise<void> => {
		if (!speechEnabled || !enabled) return;
		if (busyRef.current) return;
		busyRef.current = true;
		try {
			if (sessionIdRef.current) {
				await stop();
				return;
			}
			// 未安装或下载中：只打开下载提示，不联网、不申请麦克风权限。
			if (needsModelDownload(status)) {
				setPromptOpen(true);
				return;
			}
			let readyStatus = status;
			if (status.phase === "error") {
				readyStatus = await window.tengen.speechInput.getStatus();
				setStatus(readyStatus);
				if (needsModelDownload(readyStatus)) {
					setPromptOpen(true);
					return;
				}
			}
			if (readyStatus.phase !== "ready") return;

			const { sessionId } = await window.tengen.speechInput.start();
			sessionIdRef.current = sessionId;
			const capture = new MicrophonePcmCapture();
			captureRef.current = capture;
			try {
				await capture.start((samples) => window.tengen.speechInput.pushAudio(sessionId, samples));
			} catch {
				captureRef.current = null;
				sessionIdRef.current = null;
				await window.tengen.speechInput.cancel(sessionId);
				setStatus((current) => ({
					...current,
					phase: "error",
					errorCode: "recognizer-start-failed",
				}));
			}
		} catch {
			setStatus((current) => ({
				...current,
				phase: "error",
				errorCode: "recognizer-start-failed",
			}));
		} finally {
			busyRef.current = false;
		}
	}, [enabled, speechEnabled, status, stop]);

	const errorText = useCallback(
		(code?: SpeechInputErrorCode): string => {
			switch (code) {
				case "model-invalid":
					return t("inputBar.speech.errors.integrity");
				case "model-missing":
					return t("inputBar.speech.errors.missing");
				case "unsupported-platform":
					return t("inputBar.speech.errors.unsupported");
				default:
					return t("inputBar.speech.errors.recognizer");
			}
		},
		[t],
	);

	const modelState = speechModel.state;
	const installModel = speechModel.install;
	const cancelModelInstall = speechModel.cancel;
	const visible = speechEnabled && resolveSpeechButtonVisible(buttonVisibility, modelState);

	// 在设置中隐藏麦克风或移除模型导致入口隐藏时，立即结束录音并收起下载弹窗。
	useEffect(() => {
		if (visible) return;
		setPromptOpen(false);
		if (sessionIdRef.current) void stop();
	}, [stop, visible]);

	return useMemo(() => {
		const downloadingText =
			modelState?.phase === "downloading"
				? t("inputBar.speech.states.downloading", { progress: speechModelProgressPercent(modelState) })
				: null;
		const titleByPhase: Record<SpeechInputStatus["phase"], string> = {
			unsupported: t("inputBar.speech.errors.unsupported"),
			unavailable: downloadingText ?? errorText(status.errorCode),
			ready: t("inputBar.speech.actions.start"),
			loading: t("inputBar.speech.states.loading"),
			listening: t("inputBar.speech.actions.stop"),
			stopping: t("inputBar.speech.states.stopping"),
			error: errorText(status.errorCode),
		};
		// 未安装模型是默认状态，不在输入框下常驻提示；只展示进行中的下载与真实错误。
		const statusText =
			status.phase === "loading" || status.phase === "stopping" || status.phase === "error"
				? titleByPhase[status.phase]
				: status.phase === "unavailable"
					? downloadingText
					: null;
		return {
			visible,
			active: status.phase === "listening",
			disabled: !enabled || status.phase === "loading" || status.phase === "stopping",
			title: titleByPhase[status.phase],
			statusText,
			onToggle: () => void toggle(),
			modelPrompt: {
				open: promptOpen,
				state: modelState,
				onOpenChange: setPromptOpen,
				onInstall: installModel,
				onCancel: cancelModelInstall,
			},
		};
	}, [cancelModelInstall, enabled, errorText, installModel, modelState, promptOpen, status, t, toggle, visible]);
}
