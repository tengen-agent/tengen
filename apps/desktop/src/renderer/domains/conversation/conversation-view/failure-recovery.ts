import { atom, useAtomValue } from "jotai";
import { useCallback, useContext, useState } from "react";
import type { FailureRecoveryTarget } from "../services/failure-recovery-target";
import { ConversationFeedContext } from "./feed";

const NO_TARGET = atom<FailureRecoveryTarget | null>(null);

export interface FailureRecoveryEntry {
	/** This element is where the conversation offers continuing after its failure. */
	readonly offered: boolean;
	readonly pending: boolean;
	readonly run: () => void;
	/** Asks first, then runs; for entries that act on the user's own message. */
	readonly confirmThenRun: () => void;
}

/**
 * The failure recovery entry for one element (an error card or a prompt bubble).
 * Outside a feed that offers recovery (export, read-only views) nothing is offered.
 * Pending lasts until the request settles; a started Turn removes the entry anyway.
 */
export function useFailureRecoveryEntry(kind: FailureRecoveryTarget["kind"], id: string): FailureRecoveryEntry {
	const capability = useContext(ConversationFeedContext)?.capabilities.failureRecovery;
	const target = useAtomValue(capability?.target ?? NO_TARGET);
	const [pending, setPending] = useState(false);
	const resume = capability?.resume;
	const run = useCallback(() => {
		if (!resume) return;
		setPending(true);
		void resume()
			.catch(() => undefined)
			.finally(() => setPending(false));
	}, [resume]);
	const confirmResend = capability?.confirmResend;
	const confirmThenRun = useCallback(() => confirmResend?.(run), [confirmResend, run]);
	return { offered: Boolean(capability) && target?.kind === kind && target.id === id, pending, run, confirmThenRun };
}
