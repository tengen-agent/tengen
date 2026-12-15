import { useViewerSnapshot } from "@shared/hooks/useViewerSnapshot";
import { useMemo } from "react";
import { fullHistoryToChat } from "../../conversation/services/chat-service";

export function useSubagentTranscript(file: string | undefined) {
	const { snapshot, loading, error, retry } = useViewerSnapshot(file);
	const messages = useMemo(() => (snapshot ? fullHistoryToChat(snapshot.history) : []), [snapshot]);
	return { messages, todoItems: snapshot?.todoItems, loading, failed: error !== null, retry };
}
