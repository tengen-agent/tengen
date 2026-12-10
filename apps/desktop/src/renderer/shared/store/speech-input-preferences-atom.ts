import type { SpeechModelState } from "@preload/api";
import { atom } from "jotai";

/**
 * 输入栏麦克风图标的可见性偏好：
 * - `auto`（默认）：仅当本机离线语音模型已下载就绪或正在下载时显示，未下载默认隐藏；
 * - `show`：始终显示（未下载时点击仍可弹出下载引导）；
 * - `hide`：始终隐藏。
 */
export const SPEECH_BUTTON_VISIBILITIES = ["auto", "show", "hide"] as const;
export type SpeechButtonVisibility = (typeof SPEECH_BUTTON_VISIBILITIES)[number];

export const SPEECH_BUTTON_VISIBILITY_STORAGE_KEY = "tengen-speech-button-visibility";
export const DEFAULT_SPEECH_BUTTON_VISIBILITY: SpeechButtonVisibility = "auto";

export function isSpeechButtonVisibility(value: unknown): value is SpeechButtonVisibility {
	return typeof value === "string" && SPEECH_BUTTON_VISIBILITIES.some((item) => item === value);
}

export function isSpeechModelAvailable(state: SpeechModelState | null): boolean {
	return state?.phase === "ready" || state?.phase === "downloading";
}

export function resolveSpeechButtonVisible(
	preference: SpeechButtonVisibility,
	modelState: SpeechModelState | null,
): boolean {
	if (preference === "hide") return false;
	if (preference === "show") return true;
	return isSpeechModelAvailable(modelState);
}

function readStoredVisibility(): SpeechButtonVisibility {
	if (typeof localStorage === "undefined") return DEFAULT_SPEECH_BUTTON_VISIBILITY;
	try {
		const raw = localStorage.getItem(SPEECH_BUTTON_VISIBILITY_STORAGE_KEY);
		return isSpeechButtonVisibility(raw) ? raw : DEFAULT_SPEECH_BUTTON_VISIBILITY;
	} catch {
		return DEFAULT_SPEECH_BUTTON_VISIBILITY;
	}
}

function writeStoredVisibility(value: SpeechButtonVisibility): void {
	if (typeof localStorage === "undefined") return;
	try {
		localStorage.setItem(SPEECH_BUTTON_VISIBILITY_STORAGE_KEY, value);
	} catch {
		// Ignore storage quota or privacy-mode errors; in-memory preference still updates.
	}
}

const speechButtonVisibilityBaseAtom = atom<SpeechButtonVisibility>(readStoredVisibility());

export const speechButtonVisibilityAtom = atom(
	(get) => get(speechButtonVisibilityBaseAtom),
	(_get, set, next: SpeechButtonVisibility) => {
		const normalized = isSpeechButtonVisibility(next) ? next : DEFAULT_SPEECH_BUTTON_VISIBILITY;
		set(speechButtonVisibilityBaseAtom, normalized);
		writeStoredVisibility(normalized);
	},
);
