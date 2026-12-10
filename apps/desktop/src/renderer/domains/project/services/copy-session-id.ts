import { showToast } from "@shared/store/atoms";

export interface CopySessionIdMessages {
	readonly copied: string;
	readonly failed: string;
}

/** 提取可用于复制的会话 ID；空白字符串视为无效。 */
export function resolveCopyableSessionId(id: string | undefined): string | null {
	const trimmed = typeof id === "string" ? id.trim() : "";
	return trimmed.length > 0 ? trimmed : null;
}

function copyWithTextareaFallback(text: string): boolean {
	if (typeof document === "undefined" || !document.body) return false;
	const textarea = document.createElement("textarea");
	textarea.value = text;
	textarea.setAttribute("readonly", "true");
	textarea.style.position = "fixed";
	textarea.style.left = "-9999px";
	textarea.style.top = "0";
	document.body.appendChild(textarea);
	textarea.select();
	try {
		return typeof document.execCommand === "function" && document.execCommand("copy");
	} catch {
		return false;
	} finally {
		document.body.removeChild(textarea);
	}
}

/**
 * 将会话 ID 写入系统剪贴板并通过全局 Toast 反馈结果。
 * 供侧栏右键菜单与「管理会话」面板复用，确保行为和失败语义一致。
 */
export async function copySessionIdToClipboard(
	rawSessionId: string | undefined,
	messages: CopySessionIdMessages,
): Promise<boolean> {
	const sessionId = resolveCopyableSessionId(rawSessionId);
	if (!sessionId) return false;

	let copied = false;
	let writeError: unknown;
	try {
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(sessionId);
			copied = true;
		} else {
			copied = copyWithTextareaFallback(sessionId);
		}
	} catch (error) {
		writeError = error;
		copied = copyWithTextareaFallback(sessionId);
	}

	if (copied) {
		showToast({ variant: "success", message: messages.copied });
		return true;
	}

	console.warn("[project] copy session id failed", writeError);
	showToast({ variant: "error", message: messages.failed });
	return false;
}
