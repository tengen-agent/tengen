import type { ConversationParticipantViewModel } from "@shared/conversation";
import {
	activeSessionAtom,
	chatMessagesAtom,
	isConversationBusyAtom,
	pendingScrollToEntryAtom,
	promptPredictingAtom,
} from "@shared/store/atoms";
import type { ActivityWorkspace } from "@shared/workspace/activity-workspace";
import { atom, useAtomValue, useSetAtom, useStore } from "jotai";
import { selectAtom } from "jotai/utils";
import { useCallback, useMemo } from "react";
import { type ConversationFeed, createConversationFeed, type FailureRecoveryCapability } from "../conversation-view";
import { resolveFailureRecoveryTarget, sameFailureRecoveryTarget } from "../services/failure-recovery-target";
import { confirmFailedPromptResend, resumeSessionAfterFailure } from "../services/resume-after-failure";
import { sessionUserMessageCommands } from "./session-user-message-commands";

const activeRuntimeIdAtom = selectAtom(activeSessionAtom, (session) => session?.runtimeId ?? null);
const activeSessionPathAtom = selectAtom(activeSessionAtom, (session) => session?.sessionPath ?? null);

/** Nothing is offered while a Turn runs: the failure it would continue from is not settled yet. */
const failureRecoveryTargetAtom = selectAtom(
	atom((get) => (get(isConversationBusyAtom) ? null : resolveFailureRecoveryTarget(get(chatMessagesAtom)))),
	(target) => target,
	sameFailureRecoveryTarget,
);

interface SessionConversationFeedInput {
	/** The session shown, by durable path (or a pending open's target path). */
	readonly key: string | null;
	readonly workspace: ActivityWorkspace;
	readonly participants?: readonly ConversationParticipantViewModel[];
	readonly pendingLabel?: string;
	readonly abort?: () => void;
}

/**
 * The active session as a conversation feed. Messages and streaming state are
 * the session atoms themselves, so the composed view subscribes to them and the
 * composition above it does not re-render on every streamed delta.
 */
export function useSessionConversationFeed({
	key,
	workspace,
	participants,
	pendingLabel,
	abort,
}: SessionConversationFeedInput): ConversationFeed {
	const runtimeId = useAtomValue(activeRuntimeIdAtom);
	const sessionPath = useAtomValue(activeSessionPathAtom);
	const scrollEntry = useAtomValue(pendingScrollToEntryAtom);
	const setScrollEntry = useSetAtom(pendingScrollToEntryAtom);
	const onScrollTargetReached = useCallback(() => setScrollEntry(null), [setScrollEntry]);
	const predicting = useMemo(
		() => selectAtom(promptPredictingAtom, (map) => (runtimeId ? Boolean(map[runtimeId]) : false)),
		[runtimeId],
	);
	// Runtime capabilities (subagent cards, failure recovery) apply only once the shown session is that Runtime's.
	const shownRuntimeId = key && key === sessionPath ? (runtimeId ?? undefined) : undefined;
	const store = useStore();
	const subagentRuntimeId = shownRuntimeId;
	const failureRecovery = useMemo<FailureRecoveryCapability | undefined>(
		() =>
			shownRuntimeId
				? {
						target: failureRecoveryTargetAtom,
						resume: () => resumeSessionAfterFailure(shownRuntimeId, store),
						confirmResend: (onConfirm) => confirmFailedPromptResend(onConfirm, store),
					}
				: undefined,
		[shownRuntimeId, store],
	);
	return useMemo(
		() =>
			createConversationFeed({
				key,
				items: chatMessagesAtom,
				streaming: isConversationBusyAtom,
				predicting,
				workspace,
				...(participants ? { participants } : {}),
				...(pendingLabel ? { pendingLabel } : {}),
				...(scrollEntry ? { scrollTarget: { key: scrollEntry.entryId, onReached: onScrollTargetReached } } : {}),
				capabilities: {
					userMessageCommands: sessionUserMessageCommands,
					...(abort ? { abort } : {}),
					...(subagentRuntimeId ? { subagentRuntimeId } : {}),
					...(failureRecovery ? { failureRecovery } : {}),
				},
			}),
		[
			key,
			predicting,
			workspace,
			participants,
			pendingLabel,
			scrollEntry,
			onScrollTargetReached,
			abort,
			subagentRuntimeId,
			failureRecovery,
		],
	);
}
