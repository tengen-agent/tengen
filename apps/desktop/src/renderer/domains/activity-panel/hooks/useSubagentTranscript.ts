import { useViewerSnapshot } from "@shared/hooks/useViewerSnapshot";
import { useMemo } from "react";
import { fullHistoryToChat } from "../../conversation/services/chat-service";
import { resolveFailureRecoveryTarget } from "../../conversation/services/failure-recovery-target";

export function useSubagentTranscript(file: string | undefined) {
	const { snapshot, loading, error, retry } = useViewerSnapshot(file);
	const messages = useMemo(() => (snapshot ? fullHistoryToChat(snapshot.history) : []), [snapshot]);
	const hasRecoveryTarget = useMemo(() => resolveFailureRecoveryTarget(messages)?.action === "resume", [messages]);
	return { messages, todoItems: snapshot?.todoItems, loading, failed: error !== null, retry, hasRecoveryTarget };
}
