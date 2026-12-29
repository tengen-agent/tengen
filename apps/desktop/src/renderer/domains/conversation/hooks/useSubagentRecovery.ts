import { waitForCommittedPaint } from "@shared/lib/committed-paint";
import {
	type ChatConversationItem,
	getSubagentsForSession,
	type SubagentTask,
	subagentsBySessionAtom,
} from "@shared/store/atoms";
import { atom, useAtomValue, useStore } from "jotai";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FailureRecoveryCapability } from "../conversation-view";
import { resolveFailureRecoveryTarget, sameFailureRecoveryTarget } from "../services/failure-recovery-target";
import { confirmFailedPromptResend } from "../services/resume-after-failure";

export interface SubagentBinding {
	readonly runtimeId: string;
	readonly task: SubagentTask;
}

// 派发卡片、面板和独立查看器可能同时挂载，锁按父 Runtime、子任务和失败代次共享。
const pendingResumes = atom<ReadonlySet<string>>(new Set<string>());

export function useSubagentRecovery(binding?: SubagentBinding, messages?: readonly ChatConversationItem[]) {
	const store = useStore();
	const [failedKey, setFailedKey] = useState<string>();
	const runtimeId = binding?.runtimeId;
	const task = binding?.task;
	const id = task?.id;
	const generation = task?.generation;
	const file = task?.sessionFile;
	const key = JSON.stringify([runtimeId, id, generation]);
	const pending = useMemo(() => atom((get) => get(pendingResumes).has(key)), [key]);
	const available = useMemo(
		() =>
			atom((get) => {
				if (!runtimeId || !id || !file) return false;
				const current = getSubagentsForSession(get(subagentsBySessionAtom), runtimeId).find(
					(child) => child.id === id,
				);
				return (
					current?.status === "failed" &&
					current.sessionFile === file &&
					current.generation === generation &&
					current.parentSessionId === runtimeId &&
					current.retryAttempt === undefined &&
					!current.queuedCount
				);
			}),
		[runtimeId, id, generation, file],
	);
	const active = useAtomValue(available);
	const waiting = useAtomValue(pending);
	const target = useMemo(() => {
		if (!active || !messages) return null;
		const latest = resolveFailureRecoveryTarget(messages);
		// 子任务只恢复已入会话的失败回合，不打开主会话的发送/编辑入口。
		return latest?.action === "resume" ? { ...latest, showPromptMark: false } : null;
	}, [active, messages]);
	const source = JSON.stringify([key, file, target?.errorBlockId]);
	const committed = useRef<string | null>(null);
	useLayoutEffect(() => {
		committed.current = source;
		return () => {
			committed.current = null;
		};
	}, [source]);
	const resume = useCallback(async () => {
		if (
			!runtimeId ||
			!id ||
			generation === undefined ||
			committed.current !== source ||
			!store.get(available) ||
			store.get(pending)
		)
			return;
		setFailedKey(undefined);
		store.set(pendingResumes, (previous) => new Set(previous).add(key));
		try {
			await waitForCommittedPaint();
			if (committed.current !== source || !store.get(available)) return;
			await window.tengen.session.resumeSubagentAfterFailure(runtimeId, id, generation);
		} catch {
			// IPC 错误可能包含私有路径，界面只展示当前任务的通用失败提示。
			if (committed.current === source && store.get(available)) setFailedKey(key);
		} finally {
			store.set(pendingResumes, (previous) => {
				const next = new Set(previous);
				next.delete(key);
				return next;
			});
		}
	}, [runtimeId, id, generation, store, available, pending, key, source]);
	const failureRecovery = useMemo<FailureRecoveryCapability | undefined>(() => {
		if (!runtimeId || !file || !id) return undefined;
		return {
			target: atom(target),
			busy: atom((get) => !get(available)),
			pending: atom((get) => (get(pending) ? target : null)),
			resume: (expected) => {
				if (sameFailureRecoveryTarget(expected, target)) void resume();
			},
			confirmResend: (onConfirm) => confirmFailedPromptResend(onConfirm, store),
		};
	}, [runtimeId, file, id, target, available, pending, resume, store]);
	return {
		failureRecovery,
		resume,
		pending: waiting,
		disabled: !active || waiting,
		failed: active && failedKey === key,
	};
}
