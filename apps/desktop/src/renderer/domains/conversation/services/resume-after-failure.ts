import { i18n } from "@shared/i18n";
import { type BatchProject, batchProjectsAtom, confirmDialogAtom } from "@shared/store/atoms";
import { getDefaultStore } from "jotai";

type JotaiStore = ReturnType<typeof getDefaultStore>;

/** The batch task that owns a session, matched the same way a send to that session is. */
export function findBatchTaskForSession(
	projects: readonly BatchProject[],
	runtimeId: string,
): { readonly projectId: string; readonly taskId: string; readonly resumable: boolean } | undefined {
	for (const project of projects) {
		const task = project.tasks.find((candidate) => candidate.sessionId === runtimeId);
		if (task)
			return {
				projectId: project.id,
				taskId: task.id,
				resumable: task.status === "failed" || task.status === "paused",
			};
	}
	return undefined;
}

/**
 * Picks a session up after its failed reply. A batch task session goes through its
 * project scheduler so it keeps the project's concurrency; any other session asks
 * its Runtime directly. The new Turn reports itself through the session events.
 *
 * 调用方仅在原失败仍处于会话末尾时显示拒绝原因。
 */
export async function resumeSessionAfterFailure(
	runtimeId: string,
	store: JotaiStore = getDefaultStore(),
): Promise<void> {
	const batchTask = findBatchTaskForSession(store.get(batchProjectsAtom), runtimeId);
	if (batchTask) {
		await window.tengen.batchTasks.resumeTaskAfterFailure(batchTask.projectId, batchTask.taskId);
	} else {
		await window.tengen.session.resumeAfterFailure(runtimeId);
	}
}

/** Asks before a failed prompt is sent again; the message itself is not added twice. */
export function confirmFailedPromptResend(onConfirm: () => void, store: JotaiStore = getDefaultStore()): void {
	store.set(confirmDialogAtom, {
		title: i18n.t("chat:messageList.deliveryFailed.confirmTitle"),
		message: i18n.t("chat:messageList.deliveryFailed.confirmBody"),
		confirmLabel: i18n.t("chat:messageList.deliveryFailed.confirm"),
		cancelLabel: i18n.t("chat:messageList.interrupt.cancel"),
		onConfirm: () => onConfirm(),
	});
}
