import { createContext } from "react";

export const CHAT_CONTENT_WIDTH_KEY = "tengen-chat-content-width";
export const CHAT_CONTENT_DEFAULT_REM = 48;
export const CHAT_CONTENT_MIN_WIDTH = 560;
const CHAT_CONTENT_GUTTER = 32;

export interface ChatContentLayout {
	/** Null until measured and while dragging; do not cache transient row sizes. */
	readonly measurementWidth: number | null;
	readonly resizing: boolean;
}

export const ChatContentLayoutContext = createContext<ChatContentLayout | null>(null);

export function getChatContentWidthBounds(paneWidth: number): { min: number; max: number } {
	const pane = Math.max(0, Math.floor(paneWidth));
	// Even in a narrow pane, allow room for a symmetric scrollbar gutter.
	const min = Math.min(CHAT_CONTENT_MIN_WIDTH, Math.max(0, pane - CHAT_CONTENT_GUTTER));
	return { min, max: Math.max(min, pane - 2 * CHAT_CONTENT_GUTTER) };
}

export function readChatContentWidth(): number | null {
	try {
		const raw = localStorage.getItem(CHAT_CONTENT_WIDTH_KEY);
		if (raw === null) return null;
		const width = Math.round(Number(raw));
		return Number.isSafeInteger(width) && width >= CHAT_CONTENT_MIN_WIDTH ? width : null;
	} catch {
		return null;
	}
}

export function persistChatContentWidth(width: number | null): void {
	try {
		if (width === null) localStorage.removeItem(CHAT_CONTENT_WIDTH_KEY);
		else localStorage.setItem(CHAT_CONTENT_WIDTH_KEY, String(width));
	} catch {
		// The live preference still works if storage is unavailable.
	}
}
