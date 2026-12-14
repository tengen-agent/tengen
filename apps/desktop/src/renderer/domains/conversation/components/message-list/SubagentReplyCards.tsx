import { useSubagentClock } from "@shared/hooks/useSubagentClock";
import { subagentSummary } from "@shared/lib/subagent-presentation";
import {
	getSubagentsForSession,
	isSubagentActive,
	subagentsBySessionAtom,
	type ToolCallBlock,
} from "@shared/store/atoms";
import { useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { useOpenSubagentPanel } from "../../hooks/useOpenSubagentPanel";
import { EmbeddedToolCallBlockView } from "../blocks/ToolCallBlock";
import { useExpansion } from "./expansionStore";
import { useSubagentCardsSession } from "./SubagentCardsScope";
import { SubagentReplyCard } from "./SubagentReplyCard";

function DispatchSummary({ block }: { block: ToolCallBlock }) {
	const { t } = useTranslation("chat");
	const description = typeof block.args.description === "string" ? block.args.description : "";
	const failed = block.status === "error" || block.isError;
	const label = failed
		? t("subagentCard.dispatchFailed")
		: block.status === "cancelled"
			? t("subagentCard.cancelled")
			: block.status === "pending"
				? t("subagentCard.dispatching")
				: t("subagentCard.sent");
	return (
		<div className="flex min-w-0 gap-2 px-3 py-2 text-[12px]">
			<span className={failed ? "shrink-0 text-destructive" : "shrink-0 text-muted-foreground"}>{label}</span>
			<span className="truncate">{description || t("activityPanel.tabs.workflow")}</span>
		</div>
	);
}

export function SubagentReplyCards({ blocks, exportMode }: { blocks: ToolCallBlock[]; exportMode: boolean }) {
	const { t } = useTranslation("chat");
	const runtimeId = useSubagentCardsSession();
	const snapshot = useAtomValue(subagentsBySessionAtom);
	const open = useOpenSubagentPanel();
	const tasks = getSubagentsForSession(snapshot, runtimeId);
	const entries = blocks.map((block) => ({
		block,
		children: tasks.filter((task) => task.originToolCallId === block.toolCallId),
	}));
	const children = entries.flatMap((entry) => entry.children);
	const completed = entries.every(
		(entry) =>
			entry.block.status === "success" &&
			entry.children.length > 0 &&
			entry.children.every((task) => task.status === "completed"),
	);
	const now = useSubagentClock(!exportMode && children.some((task) => isSubagentActive(task.status)));
	const key = `dispatch:${blocks[0].toolCallId}`;
	const [expanded, toggle] = useExpansion(key, !completed);
	const [details, toggleDetails] = useExpansion(`${key}:details`);
	if (exportMode)
		return (
			<>
				{blocks.map((block) => (
					<DispatchSummary key={block.toolCallId} block={block} />
				))}
			</>
		);
	return (
		<div className="my-1.5 min-w-0 rounded-xl border border-border/50 bg-card/40">
			<div className="flex items-center gap-2 px-3 py-2 text-[12px] text-muted-foreground">
				<button
					type="button"
					className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-foreground"
					aria-expanded={expanded}
					onClick={toggle}
				>
					<span className="icon-[solar--users-group-rounded-linear] h-4 w-4 shrink-0" aria-hidden="true" />
					<span className="truncate font-medium">
						{completed
							? t("subagentCard.completed", { count: children.length })
							: t("activityPanel.tabs.workflow")}
					</span>
					{!completed && <span className="truncate">{subagentSummary(children, t)}</span>}
					<span
						className={`icon-[solar--alt-arrow-right-linear] h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${expanded ? "rotate-90" : ""}`}
						aria-hidden="true"
					/>
				</button>
				<button
					type="button"
					className="shrink-0 text-[11px] hover:text-foreground"
					aria-expanded={details}
					onClick={toggleDetails}
				>
					{t("subagentCard.details")}
				</button>
			</div>
			{expanded &&
				entries.map(({ block, children: members }) =>
					members.length && runtimeId ? (
						members.map((task) => (
							<SubagentReplyCard key={task.id} task={task} now={now} onOpen={() => open(runtimeId, task.id)} />
						))
					) : (
						<DispatchSummary key={block.toolCallId} block={block} />
					),
				)}
			{details && (
				<div className="min-w-0 space-y-2 border-t border-border/40 px-3 py-2">
					{blocks.map((block) => (
						<EmbeddedToolCallBlockView key={block.toolCallId} block={block} aliased />
					))}
				</div>
			)}
		</div>
	);
}
