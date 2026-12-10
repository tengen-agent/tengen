import { deriveAttachments, parseInputSegments, segmentsToText } from "@shared/lib/input-tokens";
import { pathBasename } from "@shared/lib/utils";
import {
	activeInputDraftKeyAtom,
	activeSessionAtom,
	appshotAttachmentAtom,
	attachedImagesAtom,
	browserCapturesAtom,
	confirmDialogAtom,
	inputSegmentsAtom,
	inputValueAtom,
	isCompactingAtom,
	type MentionedFile,
	mentionedFilesAtom,
	pendingMessageEditAtom,
	sessionInputDraftMapAtom,
} from "@shared/store/atoms";
import {
	getQueueForSession,
	isQueuePausedForSession,
	messageQueueBySessionAtom,
	messageQueuePausedBySessionAtom,
	setQueueForSessionAtom,
} from "@shared/store/message-queue-atoms";
import type { QueueCardItem, QueueCardPausedBanner, QueueCardViewLabels } from "@tengen-agent/theme-ui/chat";
import { useAtomValue, useSetAtom, useStore } from "jotai";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { focusInputEditor, replaceInputSegments } from "../components/input-bar/editor/inputEditorHandle";

export interface QueueCardModel {
	items: QueueCardItem[];
	labels: QueueCardViewLabels;
	onReorder: (orderedIds: readonly string[]) => void;
	onEdit: (id: string) => void;
	onRemove: (id: string) => void;
	paused: QueueCardPausedBanner | undefined;
}

/**
 * 队列抽屉数据模型。队列属主在主进程 kernel（ADR-0060）：本地 atom 只是镜像，
 * 增删排序全部走 IPC；镜像同时做乐观更新，等 queue.changed 回流校正。
 */
export function useQueueCardModel(runtimeId: string): QueueCardModel {
	const { t } = useTranslation("chat");
	const store = useStore();
	const queueMap = useAtomValue(messageQueueBySessionAtom);
	const setQueue = useSetAtom(setQueueForSessionAtom);
	const setConfirmDialog = useSetAtom(confirmDialogAtom);
	const fullItems = getQueueForSession(queueMap, runtimeId);
	const isCompacting = useAtomValue(isCompactingAtom);
	const pendingEditsRef = useRef(new Set<string>());

	const items = useMemo<QueueCardItem[]>(() => {
		const compactionIndex = fullItems.findIndex((item) => item.kind === "context_compaction");
		return fullItems.map((item, index) => ({
			id: item.id,
			kind: item.kind,
			displayText: item.kind === "context_compaction" ? t("inputBar.drawer.contextCompaction") : item.displayText,
			canSendNow: item.kind === "message" && !isCompacting && (compactionIndex < 0 || index < compactionIndex),
		}));
	}, [fullItems, isCompacting, t]);

	const onReorder = useCallback(
		(orderedIds: readonly string[]) => {
			const byId = new Map(fullItems.map((item) => [item.id, item]));
			const next = orderedIds.map((id) => byId.get(id)).filter((item) => item !== undefined);
			setQueue({ runtimeId, items: next });
			void window.tengen.session.reorderQueuedMessages(runtimeId, [...orderedIds]).catch((err) => {
				console.warn("[useQueueCardModel] reorder failed", err);
			});
		},
		[fullItems, runtimeId, setQueue],
	);

	const onRemove = useCallback(
		(id: string) => {
			setQueue({ runtimeId, items: fullItems.filter((item) => item.id !== id) });
			void window.tengen.session.removeQueuedMessage(runtimeId, id).catch((err) => {
				console.warn("[useQueueCardModel] remove failed", err);
			});
		},
		[fullItems, runtimeId, setQueue],
	);

	const withdrawAndFillComposer = useCallback(
		async (id: string, displayText: string) => {
			if (pendingEditsRef.current.has(id)) return;
			pendingEditsRef.current.add(id);
			try {
				const removed = await window.tengen.session.removeQueuedMessage(runtimeId, id);
				// 条目在点击瞬间已被 kernel 消费出队时，不能再填回输入框以免重复发送。
				if (!removed) return;
				const latestItems = getQueueForSession(store.get(messageQueueBySessionAtom), runtimeId);
				setQueue({ runtimeId, items: latestItems.filter((item) => item.id !== id) });

				const activeRuntimeId = store.get(activeSessionAtom)?.runtimeId;
				if (activeRuntimeId && activeRuntimeId !== runtimeId) return;

				const { segments } = parseInputSegments(displayText);
				const text = segmentsToText(segments);
				const files: MentionedFile[] = deriveAttachments(segments).map((attachment) => ({
					path: attachment.path,
					name: pathBasename(attachment.path),
					isDirectory: attachment.kind === "directory",
				}));
				store.set(pendingMessageEditAtom, null);
				store.set(appshotAttachmentAtom, null);
				store.set(browserCapturesAtom, []);
				store.set(attachedImagesAtom, []);
				store.set(inputSegmentsAtom, segments);
				store.set(inputValueAtom, text);
				store.set(mentionedFilesAtom, files);

				const draftKey = store.get(activeInputDraftKeyAtom);
				if (draftKey) {
					store.set(sessionInputDraftMapAtom, {
						...store.get(sessionInputDraftMapAtom),
						[draftKey]: { text, segments, appshot: null, captures: [] },
					});
				}

				replaceInputSegments(segments);
				focusInputEditor();
			} catch (err) {
				console.warn("[useQueueCardModel] edit failed", err);
			} finally {
				pendingEditsRef.current.delete(id);
			}
		},
		[runtimeId, setQueue, store],
	);

	const onEdit = useCallback(
		(id: string) => {
			const target = fullItems.find((item) => item.id === id);
			if (!target || target.kind === "context_compaction") return;
			const start = (): void => {
				void withdrawAndFillComposer(target.id, target.displayText);
			};
			const hasDraft =
				store.get(inputValueAtom).trim().length > 0 ||
				store.get(mentionedFilesAtom).length > 0 ||
				store.get(appshotAttachmentAtom) !== null ||
				store.get(browserCapturesAtom).length > 0;
			if (hasDraft) {
				setConfirmDialog({
					title: t("messageList.edit.overwriteDraftTitle"),
					message: t("messageList.edit.overwriteDraftBody"),
					confirmLabel: t("messageList.edit.overwriteDraftConfirm"),
					cancelLabel: t("messageList.interrupt.cancel"),
					onConfirm: start,
				});
				return;
			}
			start();
		},
		[fullItems, setConfirmDialog, store, t, withdrawAndFillComposer],
	);

	const labels = useMemo<QueueCardViewLabels>(
		() => ({
			empty: t("inputBar.drawer.queueEmpty"),
			sendNow: t("inputBar.drawer.queueSendNow"),
			edit: t("inputBar.drawer.queueEdit"),
			delete: t("inputBar.drawer.queueDelete"),
		}),
		[t],
	);

	const pausedMap = useAtomValue(messageQueuePausedBySessionAtom);
	const isPaused = isQueuePausedForSession(pausedMap, runtimeId);
	const paused = useMemo<QueueCardPausedBanner | undefined>(
		() =>
			isPaused
				? {
						label: t("inputBar.drawer.queuePaused"),
						resumeLabel: t("inputBar.drawer.queueResume"),
						onResume: () => {
							void window.tengen.session.resumeQueue(runtimeId).catch((err) => {
								console.warn("[useQueueCardModel] resumeQueue failed", err);
							});
						},
					}
				: undefined,
		[isPaused, runtimeId, t],
	);

	return { items, labels, onReorder, onEdit, onRemove, paused };
}
