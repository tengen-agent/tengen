import { i18n } from "@shared/i18n";
import type { ChatConversationItem } from "@shared/store/atoms";
import { type RefObject, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { buildChatHtmlDocument } from "../services/chat-html-export";
import { type HistoryRowSource, historyPlaceholderHeight, historySourceOf } from "../services/history-window-view";

function nextPaint(): Promise<void> {
	return new Promise((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

function safeFileName(value: string): string {
	const normalized = value.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
	return `${normalized || i18n.t("chat:chatExport.defaultSessionName")}.html`;
}

function exportFailed(error?: unknown): void {
	console.error("[ChatExport] export failed", error ?? "Incomplete history");
	const title = i18n.t("project:exportDialog.failedTitle");
	alert(error instanceof Error ? `${title}\n${error.message}` : title);
}

type Messages = readonly ChatConversationItem[];

export interface ChatExportHostModel {
	rootRef: RefObject<HTMLDivElement | null>;
	messages?: Messages;
}

export function useChatExportHostModel({
	messages,
	title,
	onFinished,
}: {
	messages: Messages;
	title: string;
	onFinished: () => void;
}): ChatExportHostModel {
	const rootRef = useRef<HTMLDivElement>(null);
	const source = useMemo(() => historySourceOf(messages), [messages]);
	const [snapshot, setSnapshot] = useState<{ source: HistoryRowSource; items: Messages }>();
	const finish = useEffectEvent(onFinished);
	const currentMessages = useEffectEvent(() => messages);

	// 只在显式导出时补齐点击当时的历史；同一来源翻页、流式追加都不能反复启动整份读取。
	useEffect(() => {
		setSnapshot(undefined);
		if (!source) return;
		let cancelled = false;
		const original = currentMessages();
		void (async () => {
			try {
				const items = await source.complete(original);
				if (cancelled) return;
				if (items.length !== original.length || items.some((item, i) => item.id !== original[i].id)) {
					exportFailed();
					finish();
					return;
				}
				setSnapshot({ source, items });
			} catch (error) {
				if (!cancelled) {
					exportFailed(error);
					finish();
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [source]);

	const items = source ? (snapshot?.source === source ? snapshot.items : undefined) : messages;
	const incomplete = useMemo(() => items?.some((item) => historyPlaceholderHeight(item) !== undefined), [items]);
	const ready = items !== undefined;
	useEffect(() => {
		if (source && !ready) return;
		let cancelled = false;
		void (async () => {
			try {
				if (incomplete) {
					exportFailed();
					return;
				}
				await document.fonts.ready;
				await nextPaint();
				const root = rootRef.current;
				if (!root || cancelled) return;
				const html = await buildChatHtmlDocument(root, title);
				if (cancelled) return;
				await window.tengen.dialog.saveHtml(safeFileName(title), html);
			} catch (error) {
				if (!cancelled) exportFailed(error);
			} finally {
				if (!cancelled) finish();
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [incomplete, ready, source, title]);

	return { rootRef, messages: incomplete ? undefined : items };
}
