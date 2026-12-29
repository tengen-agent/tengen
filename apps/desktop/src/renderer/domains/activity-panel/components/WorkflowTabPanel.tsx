import { SubagentResumeButton } from "@domains/conversation/components/SubagentResumeButton";
import { TranscriptConversation } from "@domains/conversation/components/TranscriptConversation";
import { Button } from "@shared/components/ui/button";
import { subagentName } from "@shared/lib/subagent-presentation";
import { isSubagentActive } from "@shared/store/atoms";
import { useNavigate } from "@tanstack/react-router";
import { WorkflowTabPanelView } from "@tengen-agent/theme-ui/activity/WorkflowTabPanelView";
import { TodoTimeline } from "@tengen-agent/theme-ui/chat";
import { useTranslation } from "react-i18next";
import { useTodoLabels } from "../hooks/useTodoTabPanelModel";
import { useWorkflowTabPanelModel } from "../hooks/useWorkflowTabPanelModel";
import { useActivityWorkspace } from "../registry/context";

export function WorkflowTabPanel(): JSX.Element {
	const { t } = useTranslation("chat");
	const navigate = useNavigate();
	const todoLabels = useTodoLabels();
	const { selected, selectedRuntimeId, transcript, ...model } = useWorkflowTabPanelModel();
	const subagent = selected && selectedRuntimeId ? { runtimeId: selectedRuntimeId, task: selected } : undefined;
	const workspace = useActivityWorkspace();
	const file = selected?.sessionFile;
	const waiting = transcript.loading || (!file && selected && isSubagentActive(selected.status));
	return (
		<WorkflowTabPanelView
			items={model.items}
			emptyLabel={t("activityPanel.workflow.empty")}
			stopLabel={t("activityPanel.workflow.stop")}
			noTranscriptLabel={
				waiting
					? t("subagentCard.waitingForSession")
					: selected?.finalText || t("activityPanel.workflow.noTranscript")
			}
			hasTranscript={transcript.messages.length > 0}
			messageList={
				<TranscriptConversation
					key={file}
					feedKey={file ?? null}
					messages={transcript.messages}
					workspace={workspace}
					isStreaming={selected?.status === "running"}
					subagent={subagent}
				/>
			}
			onSelect={model.onSelect}
			onStop={model.onStop}
		>
			{transcript.todoItems?.length ? (
				<details key={file} open className="group/todos min-w-0 basis-full border-b border-border/50 pb-1">
					<summary className="flex cursor-pointer list-none items-center gap-1 py-1 text-[12px] font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
						<span
							aria-hidden="true"
							className="icon-[solar--alt-arrow-down-linear] size-3.5 shrink-0 -rotate-90 group-open/todos:rotate-0"
						/>
						{t("activityPanel.tabs.todo")}
					</summary>
					<TodoTimeline
						items={transcript.todoItems}
						labels={todoLabels}
						className="max-h-[min(18vh,9rem)] overflow-y-auto [overflow-wrap:anywhere]"
					/>
				</details>
			) : null}
			{subagent?.task.status === "failed" && !transcript.loading && !transcript.hasRecoveryTarget && (
				<SubagentResumeButton {...subagent} />
			)}
			{model.stopFailed && (
				<span role="alert" className="text-[12px] text-destructive">
					{t("subagentCard.stopFailed")}
				</span>
			)}
			{transcript.failed && (
				<>
					<span role="alert" className="text-[12px] text-destructive">
						{t("subagentCard.loadFailed")}
					</span>
					<Button variant="ghost" size="sm" onClick={transcript.retry}>
						{t("subagentCard.retry")}
					</Button>
				</>
			)}
			{file && selected && !transcript.loading && !transcript.failed && (
				<Button
					variant="ghost"
					size="sm"
					className="ml-auto min-w-0 text-[12px]"
					onClick={() =>
						void navigate({
							to: "/viewer/$path",
							params: { path: encodeURIComponent(file) },
							search: { origin: "subagent" },
						})
					}
				>
					<span className="truncate">{t("subagentCard.open", { name: subagentName(selected) })}</span>
					<span aria-hidden="true" className="icon-[solar--arrow-right-up-linear] h-3.5 w-3.5" />
				</Button>
			)}
		</WorkflowTabPanelView>
	);
}
