import { MessageFeedNavigationRecipe } from "@shared/components/message-feed/MessageFeedNavigationRecipe";
import { useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { historySourceOf, searchHistoryRows } from "../../services/history-window-view";
import {
	buildMessageNavigationTurns,
	MESSAGE_NAVIGATION_MIN_TURNS,
} from "./messageNavigationModel";
import type { ChatConversationItem } from "./types";

export function MessageTimeline({
	activeMessageIndex,
	messages,
	onNavigate,
}: {
	activeMessageIndex: number;
	messages: readonly ChatConversationItem[];
	onNavigate: (messageIndex: number) => void;
}): JSX.Element | null {
	const { t } = useTranslation("chat");
	const turns = useMemo(() => buildMessageNavigationTurns(messages), [messages]);
	const source = useMemo(() => historySourceOf(messages), [messages]);
	// 翻页与流式更新会换掉数组，只有更换历史源才需要重启当前查询。
	const current = useRef(messages);
	useLayoutEffect(() => {
		current.current = messages;
	}, [messages]);
	const searchEntries = useMemo(
		() => source ? (query: string) => searchHistoryRows(current.current, query) : undefined,
		[source],
	);
	const labels = useMemo(
		() => ({
			open: t("messageList.navigation.open"),
			title: t("messageList.navigation.title"),
			description: t("messageList.navigation.description"),
			totalLabel: t("messageList.navigation.totalLabel"),
			count: (count: number) => t("messageList.navigation.count", { count }),
			currentLabel: t("messageList.navigation.currentLabel"),
			current: (turnNumber: number) => t("messageList.navigation.current", { turnNumber }),
			noResults: t("messageList.navigation.noResults"),
			close: t("messageList.navigation.close"),
			searchPlaceholder: t("messageList.navigation.searchPlaceholder"),
			searchLabel: t("messageList.navigation.searchLabel"),
			jumpTo: (preview: string) => t("messageList.navigation.jumpTo", { preview }),
			emptyRequest: t("messageList.navigation.emptyUser"),
		}),
		[t],
	);
	if (turns.length < MESSAGE_NAVIGATION_MIN_TURNS) return null;
	return (
		<MessageFeedNavigationRecipe
			activeItemIndex={activeMessageIndex}
			turns={turns}
			searchEntries={searchEntries}
			onNavigate={onNavigate}
			labels={labels}
		/>
	);
}
