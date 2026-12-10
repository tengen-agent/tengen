import type { SpeechModelState } from "@preload/api";
import { useCallback, useEffect, useState } from "react";

export interface SpeechModelController {
	/** 尚未读取到本地安装状态时为 null。 */
	readonly state: SpeechModelState | null;
	/** 最近一次安装/取消/移除请求本身失败（例如 IPC 被拒绝或移除时文件被占用）。 */
	readonly actionFailed: boolean;
	readonly install: () => void;
	readonly cancel: () => void;
	readonly remove: () => void;
}

function downloadingFrom(state: SpeechModelState): SpeechModelState {
	return {
		supported: state.supported,
		modelId: state.modelId,
		totalBytes: state.totalBytes,
		phase: "downloading",
		downloadedBytes: 0,
	};
}

/**
 * 离线语音模型的安装状态与显式操作，供输入栏提示与设置页共用。
 *
 * 挂载时只读取本地安装状态；只有 {@link SpeechModelController.install} 会让主进程联网下载。
 */
export function useSpeechModel(enabled: boolean): SpeechModelController {
	const [state, setState] = useState<SpeechModelState | null>(null);
	const [actionFailed, setActionFailed] = useState(false);

	useEffect(() => {
		if (!enabled) return;
		let active = true;
		const unsubscribe = window.tengen.speechInput.onEvent((event) => {
			if (active && event.type === "model") setState(event.state);
		});
		void window.tengen.speechInput.getModelState().then(
			(next) => {
				if (active) setState(next);
			},
			() => {
				if (active) setActionFailed(true);
			},
		);
		return () => {
			active = false;
			unsubscribe();
		};
	}, [enabled]);

	const run = useCallback((operation: () => Promise<SpeechModelState>): void => {
		setActionFailed(false);
		void operation().then(setState, () => {
			setActionFailed(true);
			// 请求失败时撤销乐观状态，以主进程的实际状态为准。
			void window.tengen.speechInput.getModelState().then(setState, () => undefined);
		});
	}, []);

	const install = useCallback((): void => {
		if (!enabled) return;
		// 先呈现「下载中」，不等待主进程开始网络请求；进度随后由 model 事件补齐。
		setState((current) => (current ? downloadingFrom(current) : current));
		run(() => window.tengen.speechInput.installModel());
	}, [enabled, run]);

	const cancel = useCallback((): void => {
		if (enabled) run(() => window.tengen.speechInput.cancelModelInstall());
	}, [enabled, run]);

	const remove = useCallback((): void => {
		if (enabled) run(() => window.tengen.speechInput.removeModel());
	}, [enabled, run]);

	return { state, actionFailed, install, cancel, remove };
}
