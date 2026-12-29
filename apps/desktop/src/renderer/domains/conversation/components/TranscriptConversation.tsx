import type { ChatConversationItem } from "@shared/store/chat-atoms";
import type { ActivityWorkspace } from "@shared/workspace/activity-workspace";
import { useTranslation } from "react-i18next";
import { Conversation, useSnapshotConversationFeed } from "../conversation-view";
import { type SubagentBinding, useSubagentRecovery } from "../hooks/useSubagentRecovery";

export interface TranscriptConversationProps {
	/** The transcript's path; scopes scroll position and expansion state. */
	readonly feedKey: string | null;
	readonly messages: readonly ChatConversationItem[];
	readonly workspace: ActivityWorkspace;
	readonly isStreaming?: boolean;
	readonly subagent?: SubagentBinding;
}

/**
 * 只读记录不提供普通会话指令。只有宿主绑定的子任务可以恢复自己的失败回合。
 */
export function TranscriptConversation({ feedKey, messages, workspace, isStreaming, subagent }: TranscriptConversationProps) {
	const { t } = useTranslation("chat");
	const binding = feedKey && subagent?.task.sessionFile === feedKey ? subagent : undefined;
	const { failureRecovery, failed } = useSubagentRecovery(binding, messages);
	const feed = useSnapshotConversationFeed({
		key: feedKey,
		failureRecovery,
		messages,
		workspace,
		...(isStreaming !== undefined ? { isStreaming } : {}),
	});
	return (
		<Conversation.Root feed={feed}>
			{failed && <div role="alert" className="px-3 text-[12px] text-destructive">{t("subagentCard.resumeFailed")}</div>}
			<Conversation.Viewport>
				<Conversation.Messages />
				<Conversation.Footer />
				<Conversation.TimelineRail />
				<Conversation.ScrollToBottom />
			</Conversation.Viewport>
		</Conversation.Root>
	);
}
