import { atom, useAtomValue } from "jotai";
import { useContext } from "react";
import type { FailureRecoveryTarget } from "../services/failure-recovery-target";
import { ConversationFeedContext } from "./feed";

const NO_TARGET = atom<FailureRecoveryTarget | null>(null);
const IDLE = atom(false);

type EntryKind = "error-block" | "user-message";

function matches(target: FailureRecoveryTarget | null, kind: EntryKind, id: string): boolean {
	return kind === "error-block"
		? target?.errorBlockId === id
		: target?.showPromptMark === true && target.promptId === id;
}

/** 会话里的旧卡片保留禁用入口；只读视图和导出不提供恢复能力。 */
export function useFailureRecoveryEntry(kind: EntryKind, id: string) {
	const capability = useContext(ConversationFeedContext)?.capabilities.failureRecovery;
	const target = useAtomValue(capability?.target ?? NO_TARGET);
	const inFlight = useAtomValue(capability?.pending ?? NO_TARGET);
	const busy = useAtomValue(capability?.busy ?? IDLE);
	const pending = matches(inFlight, kind, id);
	const available = matches(target, kind, id) && !busy && !inFlight;
	const run = () => {
		if (available && target) capability?.resume(target);
	};
	return {
		offered: kind === "error-block" ? Boolean(capability) : available || pending,
		pending,
		disabled: !available,
		busy: busy || Boolean(inFlight),
		run,
		confirmThenRun: () => capability?.confirmResend(run),
	};
}
