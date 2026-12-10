import { pluginSendMessageRef } from "@domains/plugins/runtime/plugin-host-bridge";
import {
	abortMessageFnRef,
	detachSessionFnRef,
	type OpenSessionOptions,
	openSessionFnRef,
	type SendMessageOptions,
	type SendMessageResult,
	type SessionExecutionMode,
	sendMessageFnRef,
	sendQueuedNowFnRef,
} from "@shared/store/atoms";
import { type MutableRefObject, useEffect } from "react";
import { useSessionMessageSender } from "./useSessionMessageSender";
import { useSessionOpener } from "./useSessionOpener";

interface SessionManagerResult {
	openSession: (
		cwd: string,
		sessionPath?: string,
		executionMode?: SessionExecutionMode,
		options?: OpenSessionOptions,
	) => Promise<void>;
	detachSession: () => void;
	sendMessage: (overrideText?: string, options?: SendMessageOptions) => Promise<SendMessageResult | undefined>;
	abortMessage: () => Promise<void>;
	sendQueuedNow: (runtimeId: string, id: string) => Promise<void>;
	openSessionRef: MutableRefObject<SessionManagerResult["openSession"] | undefined>;
}

export function useSessionManager(): SessionManagerResult {
	const { openSession, detachSession, openSessionRef, bumpSuggestionToken } = useSessionOpener();
	const { sendMessage, abortMessage, sendQueuedNow } = useSessionMessageSender({
		bumpSuggestionToken,
	});

	openSessionFnRef.current = openSession;
	detachSessionFnRef.current = detachSession;
	pluginSendMessageRef.current = sendMessage;
	sendMessageFnRef.current = sendMessage;
	abortMessageFnRef.current = abortMessage;
	sendQueuedNowFnRef.current = sendQueuedNow;

	useEffect(() => {
		detachSessionFnRef.current = detachSession;
		return () => {
			if (detachSessionFnRef.current === detachSession) detachSessionFnRef.current = null;
		};
	}, [detachSession]);

	return { openSession, detachSession, sendMessage, abortMessage, sendQueuedNow, openSessionRef };
}
