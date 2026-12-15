import type { HistoryWindowVersion, RuntimeHost, SessionEvent } from "@tengen/runtime-core";
import type { SessionHistoryViewer } from "./session-history-viewer.js";

export function sameHistoryVersion(expected: HistoryWindowVersion, actual?: HistoryWindowVersion): boolean {
	return (
		actual !== undefined &&
		expected.sessionId === actual.sessionId &&
		expected.activeLeafId === actual.activeLeafId &&
		expected.journalVersion === actual.journalVersion &&
		expected.documentRevision === actual.documentRevision
	);
}

/** 先缓冲同步回放。失配的尝试不能让调用方看到任何事件，否则重新 attach 会重复回放。 */
export function attachWindowIfCurrent(
	runtime: Pick<RuntimeHost, "getSessionPath" | "attachHistoryWindow">,
	viewer: Pick<SessionHistoryViewer, "windowVersion">,
	sessionId: string,
	handleId: unknown,
	listener: (event: SessionEvent) => void,
) {
	if (typeof handleId !== "string") return;
	const path = runtime.getSessionPath(sessionId);
	const expected = path && viewer.windowVersion(handleId, path);
	if (!expected) return;
	let pending: SessionEvent[] | undefined = [];
	const attachment = runtime.attachHistoryWindow(sessionId, (event) => {
		if (pending) pending.push(event);
		else listener(event);
	});
	if (!attachment) return;
	if (!sameHistoryVersion(expected, attachment.version)) {
		attachment.unsubscribe();
		return;
	}
	try {
		for (const event of pending) listener(event);
		pending = undefined;
		return { ...attachment, confirmedWindow: handleId };
	} catch (error) {
		attachment.unsubscribe();
		throw error;
	}
}
