const CONVERSATION_FILE_SUFFIX = ".conversation.jsonl";
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function basename(filePath: string): string {
	const segments = filePath.split(/[/\\]/);
	return segments[segments.length - 1] ?? "";
}

function decodeBase64UrlUtf8(encoded: string): string | undefined {
	if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return undefined;
	const standard = encoded.replace(/-/g, "+").replace(/_/g, "/");
	const padding = (4 - (standard.length % 4)) % 4;
	try {
		const binary = atob(`${standard}${"=".repeat(padding)}`);
		const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
		if (!decoded || /[\r\n\0]/.test(decoded)) return undefined;
		return decoded;
	} catch {
		return undefined;
	}
}

/**
 * Extract the stable agent session id from a persisted conversation file path:
 * 1. Current `FileConversationRepository` format: `<base64url(sessionId)>.conversation.jsonl`
 * 2. Legacy jsonl format containing a plain UUID in the filename
 */
export function sessionIdFromPath(sessionPath: string | null | undefined): string | undefined {
	if (!sessionPath) return undefined;
	const fileName = basename(sessionPath);
	if (fileName.endsWith(CONVERSATION_FILE_SUFFIX)) {
		const encoded = fileName.slice(0, -CONVERSATION_FILE_SUFFIX.length);
		const decoded = decodeBase64UrlUtf8(encoded);
		if (decoded) return decoded;
	}
	return sessionPath.match(UUID_RE)?.[0];
}

/**
 * Resolve the active session id for querying per-session image history.
 * Prefer the host-provided runtime session id (matches `session.id` persisted by
 * `generate_image` / `edit_image`), falling back to decoding `sessionPath` when
 * the runtime handle has not attached yet.
 */
export function resolveActiveSessionId(conversation: {
	readonly id?: string | null;
	readonly sessionPath?: string | null;
}): string | undefined {
	const direct = typeof conversation.id === "string" ? conversation.id.trim() : "";
	if (direct.length > 0) return direct;
	return sessionIdFromPath(conversation.sessionPath);
}
