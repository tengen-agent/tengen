import { Button } from "@shared/components/ui/button";
import { ToolActivityIcon } from "./ToolActivityIcon";
import { CODEMODE_TOOL } from "@shared/conversation/codemode-details";
import { toCodemodeRun } from "@shared/conversation/codemode-runs";
import { subagentFailureDetail } from "@shared/lib/subagent-presentation";
import type { ToolCallBlock } from "@shared/store/atoms";
import { ToolCall } from "@tengen-agent/theme-ui/chat/ToolCallBlockView";
import { Component, type ErrorInfo, type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PluginI18nBoundary } from "../../../plugins/runtime/plugin-i18n";
import {
	projectToolCallBlock,
	useToolCallBackgroundTask,
	useToolCallExpansion,
	useToolCallLabel,
	useToolCallPluginSlot,
	useToolCallTiming,
} from "../../hooks/useToolCallBlockCapabilities";
import { historyToolText } from "../../services/history-window-view";
import { isApprovedPlanBlock } from "../../services/plan-review";
import { useExpansion } from "../message-list/expansionStore";
import { McpAppSurface } from "../mcp-app/McpAppSurface";
import { CodemodeEntryCard } from "../codemode/CodemodeEntryCard";
import { PlanEntryCard } from "../PlanEntryCard";
import { MarkdownContent } from "./TextBlock";
import { AskUserQuestionView } from "./tool-views/AskUserQuestionView";
import { ExitPlanModeView } from "./tool-views/ExitPlanModeView";
import { BashTerminalCard } from "./tool-views/BashTerminalCard";
import { EditDiffView } from "./tool-views/EditDiffView";
import { KbFilterByTagsView, KbListTagsView, KbWritePageView } from "./tool-views/KnowledgeToolViews";
import { ReadImageView } from "./tool-views/ReadImageView";
import { WriteContentView } from "./tool-views/WriteContentView";
import { formatDurationPrecise, formatPhases, formatStartedAt } from "./tool-views/shared/format";
import { getStringArg, parseMcpTool } from "./tool-views/shared/parse-tool";
import { diffStatsViewProps, getToolCallDiffStats } from "./tool-views/shared/tool-diff-stats";
import { projectToolTiming } from "./tool-views/shared/tool-timing";
import { ToolPathTooltip } from "./tool-views/shared/ToolPathTooltip";

interface ToolCallBlockProps {
	block: ToolCallBlock;
	exportMode?: boolean;
	liveDiff?: boolean;
	/** Work 模式传 true：工具名走 i18n 语义别名。 */
	aliased?: boolean;
}

class PluginToolCallErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	state = { failed: false };

	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}

	componentDidCatch(error: Error, info: ErrorInfo): void {
		console.error("Plugin tool-call slot failed", error, info.componentStack);
	}

	render(): ReactNode {
		return this.state.failed ? null : this.props.children;
	}
}

function PluginToolCallContent({
	block,
	mdIntro,
	pluginSlot,
}: {
	block: ToolCallBlock;
	mdIntro: string;
	pluginSlot: NonNullable<ReturnType<typeof useToolCallPluginSlot>>;
}) {
	const SlotComponent = pluginSlot.component;
	return (
		<>
			{mdIntro ? <MarkdownContent text={mdIntro} className="mb-2" /> : null}
			<PluginToolCallErrorBoundary>
				<PluginI18nBoundary pluginId={pluginSlot.pluginId}>
					<SlotComponent
						toolCall={{
							toolCallId: block.toolCallId,
							toolName: block.toolName,
							args: block.args,
						status: block.status,
							result: block.result,
							isError: block.isError,
						}}
					/>
				</PluginI18nBoundary>
			</PluginToolCallErrorBoundary>
		</>
	);
}

/** 已批准的计划不是一条工具记录，而是通往计划页的入口；导出的静态页面没有活动面板，仍走普通视图。 */
function approvedPlanOf(block: ToolCallBlock, exportMode: boolean): string | null {
	if (exportMode || !isApprovedPlanBlock(block)) return null;
	return block.uiDetails?.planReview?.plan ?? getStringArg(block.args, "plan");
}

function ToolCallContent({
	block,
	exportMode,
	backgroundTask,
}: {
	block: ToolCallBlock;
	exportMode: boolean;
	backgroundTask: ReturnType<typeof useToolCallBackgroundTask>;
}) {
	const { t } = useTranslation("chat");
	const projection = projectToolCallBlock(block, exportMode);

	if (block.toolName === CODEMODE_TOOL) {
		return <CodemodeEntryCard run={toCodemodeRun(block)} exportMode={exportMode} />;
	}
	const timing = projectToolTiming(block);
	if (projection.shellCommand) {
		return (
			<BashTerminalCard
				command={projection.shellCommand}
				result={block.result}
				ansiResult={block.uiDetails?.ansiOutput}
				streamingOutput={block.streamingOutput}
				streamingAnsiOutput={block.streamingAnsiOutput}
				status={block.status}
				isError={block.isError}
				startedAt={block.startedAt}
				durationMs={block.durationMs}
				phases={block.phases}
				runInBackground={block.args.run_in_background === true}
				backgroundTask={backgroundTask}
			/>
		);
	}

	return (
		<>
			{block.mcpApp && !exportMode ? (
				<div data-font-scope="ui">
					<McpAppSurface attachment={block.mcpApp} input={block.args} />
				</div>
			) : null}
			{projection.hasMeta && block.startedAt !== undefined ? (
				<div
					className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground/50"
					title={t("toolCall.metaLabel")}
				>
					<span className="font-medium text-muted-foreground/60">{t("toolCall.meta")}</span>
					<span className="tabular-nums">{formatStartedAt(timing.start ?? block.startedAt)}</span>
					{timing.durationMs !== undefined && (timing.breakdown || timing.start !== block.startedAt) ? (
						<>
							<span>{t("toolCall.total")} {formatDurationPrecise(timing.durationMs)}</span>
							{timing.breakdown && (
								<>
									<span>{t("toolCall.generation")} {formatDurationPrecise(timing.breakdown.generation)}</span>
									<span>{t("toolCall.waiting")} {formatDurationPrecise(timing.breakdown.waiting)}</span>
								</>
							)}
							{block.durationMs !== undefined && <span>{t("toolCall.execution")} {formatDurationPrecise(block.durationMs)}</span>}
						</>
					) : block.durationMs !== undefined ? (
						<>
							<span className="text-muted-foreground/30">·</span>
							<span className="tabular-nums">{formatDurationPrecise(block.durationMs)}</span>
						</>
					) : null}
					{block.phases && block.phases.length > 0 && block.durationMs !== undefined ? (
						<>
							<span className="text-muted-foreground/30">·</span>
							<span className="break-all">{formatPhases(block.phases, block.durationMs)}</span>
						</>
					) : null}
				</div>
			) : null}
			<ToolSpecificContent block={block} projection={projection} />
			{projection.audioPreviews.length > 0 ? (
				<div className="mt-2 grid gap-2">
					{projection.audioPreviews.map((audio, index) => (
						<audio
							key={`${audio.mimeType}-${index}`}
							controls
							preload="metadata"
							aria-label={t("toolCall.audioPreview")}
							src={`data:${audio.mimeType};base64,${audio.data}`}
						/>
					))}
				</div>
			) : null}
			{block.isError && block.uiDetails?.toolSearch?.kind !== "not_loaded" ? (
				<div className="mt-1 text-[11px] font-medium text-destructive/70">{t("toolCall.error")}</div>
			) : null}
		</>
	);
}

function InvokeSkillContentView({ block }: { block: ToolCallBlock }) {
	const { t } = useTranslation("chat");
	const [showBody, setShowBody] = useState(false);
	const skillName = getStringArg(block.args, "name");
	const skillArgs = getStringArg(block.args, "args");
	const bodyText = block.result?.trim() ?? "";

	return (
		<div className="flex flex-col gap-1.5 rounded-lg border border-border/50 bg-card/40 px-3 py-2 text-[12px]">
			<div className="flex flex-wrap items-center gap-2">
				<span className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
					<span className="icon-[solar--magic-stick-3-linear] h-3 w-3" aria-hidden="true" />
					{skillName ?? t("toolLabel.alias.invoke_skill")}
				</span>
				{skillArgs ? (
					<span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground/80">
						{skillArgs}
					</span>
				) : null}
			</div>
			{bodyText ? (
				<div>
					<button
						type="button"
						onClick={() => setShowBody((prev) => !prev)}
						aria-expanded={showBody}
						className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11px] text-muted-foreground/70 transition-colors hover:bg-muted/50 hover:text-foreground"
					>
						<span
							className={`icon-[solar--alt-arrow-right-linear] h-3 w-3 transition-transform duration-200 ${showBody ? "rotate-90" : ""}`}
						/>
						{showBody ? t("toolCall.hideSkillPrompt") : t("toolCall.showSkillPrompt")}
					</button>
					{showBody ? (
						<pre className="mt-1.5 max-h-[260px] overflow-auto rounded-md border border-border/40 bg-muted/25 p-2 font-mono text-[11px] leading-[1.55] whitespace-pre-wrap break-words text-muted-foreground/75">
							{bodyText}
						</pre>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function ToolSpecificContent({
	block,
	projection,
}: {
	block: ToolCallBlock;
	projection: ReturnType<typeof projectToolCallBlock>;
}) {
	const { t } = useTranslation("chat");
	const result = block.uiDetails?.subagentResult;
	if (
		block.toolName === "subagent_master" &&
		block.args.action === "result" &&
		block.status === "success" &&
		!block.isError &&
		result
	) {
		const text =
			result.status === "failed"
				? t("subagentCard.result.failed", {
						reason: subagentFailureDetail(result, t),
						interpolation: { escapeValue: false },
					})
				: t(`subagentCard.result.${result.status}`);
		return <PlainToolResult text={text} />;
	}
	if (projection.showImagePreview) {
		return (
			<div className="grid gap-2 sm:grid-cols-2">
				{projection.imagePreviews.map((image, index) => (
					<ReadImageView key={`${image.mimeType}-${index}`} image={image} />
				))}
			</div>
		);
	}
	if (block.toolName === "invoke_skill") {
		return (
			<>
				<InvokeSkillContentView block={block} />
				<ToolErrorResult block={block} />
			</>
		);
	}
	if (block.toolName === "write") {
		return (
			<>
				<WriteContentView block={block} />
				<ToolErrorResult block={block} />
			</>
		);
	}
	if (block.toolName === "edit") {
		return (
			<>
				<EditDiffView block={block} />
				<ToolErrorResult block={block} />
			</>
		);
	}
	if (block.toolName === "ask_user_question") return <AskUserQuestionView block={block} />;
	if (block.toolName === "exit_plan_mode") {
		return (
			<>
				<ExitPlanModeView block={block} />
				<ToolErrorResult block={block} />
			</>
		);
	}
	if (block.toolName === "kb_filter_by_tags") return <KbFilterByTagsView block={block} />;
	if (block.toolName === "kb_list_available_tags") return <KbListTagsView block={block} />;
	if (block.toolName === "kb_write_page") return <KbWritePageView block={block} />;
	if (block.status === "pending" && block.streamingOutput) {
		return <StreamingToolOutput text={block.streamingOutput} />;
	}
	if (!projection.hasResult) return null;
	const load = historyToolText(block);
	return load ? <HistoryToolResult load={load} /> : <PlainToolResult text={block.result} />;
}

function PlainToolResult({ text }: { text?: string }) {
	return (
		<pre className="max-h-[300px] overflow-auto whitespace-pre-wrap break-words text-[11px] leading-[1.5] text-muted-foreground/60">
			{text}
		</pre>
	);
}

function HistoryToolResult({ load }: { load: () => Promise<string> }) {
	const { t } = useTranslation("settings");
	const [result, setResult] = useState<{ load: typeof load; attempt: number; text?: string }>();
	const [attempt, retry] = useState(0);
	useEffect(() => {
		let disposed = false;
		setResult(undefined);
		void (async () => {
			try {
				const text = await load();
				if (!disposed) setResult({ load, attempt, text });
			} catch (error) {
				if (disposed) return;
				console.warn("[ToolCall] History read failed", error instanceof Error ? error.name : "unknown");
				setResult({ load, attempt });
			}
		})();
		return () => {
			disposed = true;
		};
	}, [load, attempt]);
	if (result?.load !== load || result.attempt !== attempt) {
		return (
			<div role="status" className="text-xs text-muted-foreground">
				{t("loading")}
			</div>
		);
	}
	if (result.text !== undefined) return <PlainToolResult text={result.text} />;
	return (
		<div role="alert" className="flex items-center gap-2 text-xs text-destructive">
			{t("loadFailed")}
			<Button type="button" variant="ghost" size="sm" onClick={() => retry((value) => value + 1)}>
				{t("retry")}
			</Button>
		</div>
	);
}

function StreamingToolOutput({ text }: { text: string }) {
	const { t } = useTranslation("chat");
	const scrollRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);

	useEffect(() => {
		const container = scrollRef.current;
		if (!container || !pinnedToBottomRef.current) return;
		container.scrollTop = container.scrollHeight;
	}, [text]);

	return (
		<div
			className="min-w-0 overflow-hidden rounded-lg border border-border/40 bg-muted/20"
			data-tool-streaming-output=""
		>
			<div className="flex items-center gap-2 border-b border-border/30 bg-muted/25 px-2.5 py-1">
				<span className="text-[10.5px] font-medium text-muted-foreground/75">
					{t("bashTerminalCard.outputTitle")}
				</span>
				<span className="conversation-detail-badge rounded-full bg-primary/10 text-primary">
					<span className="tengen-live-dot h-1.5 w-1.5 rounded-full bg-primary/80" aria-hidden="true" />
					{t("bashTerminalCard.outputLiveBadge")}
				</span>
			</div>
			<div
				ref={scrollRef}
				onScroll={() => {
					const container = scrollRef.current;
					if (!container) return;
					const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
					pinnedToBottomRef.current = distanceFromBottom <= 24;
				}}
				className="max-h-[240px] overflow-auto px-2.5 py-2"
			>
				<pre className="m-0 min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.5] text-foreground/75">
					{text}
				</pre>
			</div>
		</div>
	);
}

function ToolErrorResult({ block }: { block: ToolCallBlock }) {
	// A not-loaded stub result is guidance for the model, not a failure the user needs to see in red.
	const tone = block.uiDetails?.toolSearch?.kind === "not_loaded" ? "text-muted-foreground/60" : "text-destructive/70";
	return block.isError && block.result ? (
		<pre
			className={`mt-2 max-h-[300px] overflow-auto whitespace-pre-wrap break-words text-[11px] leading-[1.5] ${tone}`}
		>
			{block.result}
		</pre>
	) : null;
}

function formatToolArgsJson(args: Record<string, unknown>): string {
	try {
		return JSON.stringify(args, null, 2);
	} catch {
		return String(args);
	}
}

function getEmbeddedDisplayArgs(block: ToolCallBlock, hasShellCommand: boolean): Record<string, unknown> | null {
	const entries = Object.entries(block.args).filter(([key, value]) => {
		if (value === undefined) return false;
		// bash/shell 下方 BashTerminalCard 已完整展示 command，避免重复显示。
		if (hasShellCommand && key === "command") return false;
		return true;
	});
	if (entries.length === 0) return null;
	return Object.fromEntries(entries);
}

function EmbeddedToolCallDetails({
	block,
	aliased,
	hasShellCommand,
}: {
	block: ToolCallBlock;
	aliased: boolean;
	hasShellCommand: boolean;
}) {
	const { t } = useTranslation("chat");
	const label = useToolCallLabel(block, aliased);
	const mcp = parseMcpTool(block.toolName);
	const displayName = mcp ? `${mcp.server} / ${mcp.tool}` : label.name;
	const showRawName = displayName !== block.toolName;
	const displayArgs = getEmbeddedDisplayArgs(block, hasShellCommand);

	return (
		<div className="mb-2 flex flex-col gap-1.5">
			<div className="flex flex-wrap items-center gap-1.5 text-[11px]">
				<span className="font-medium text-foreground/80">{displayName}</span>
				{showRawName ? (
					<span className="rounded-md border border-border/40 bg-muted/40 px-1.5 py-px font-mono text-[10px] text-muted-foreground/75">
						{block.toolName}
					</span>
				) : null}
			</div>
			{displayArgs ? (
				<div className="flex flex-col gap-1">
					<span className="text-[10px] font-medium text-muted-foreground/60">{t("toolCall.args")}</span>
					<pre className="max-h-[220px] overflow-auto rounded-lg border border-border/40 bg-muted/25 p-2 font-mono text-[11px] leading-[1.5] whitespace-pre-wrap break-words text-muted-foreground/75">
						{formatToolArgsJson(displayArgs)}
					</pre>
				</div>
			) : null}
		</div>
	);
}

export function ToolCallBlockViewHost({
	block,
	exportMode = false,
	liveDiff = false,
	aliased = false,
}: ToolCallBlockProps): JSX.Element {
	const { t } = useTranslation("chat");
	const diff = diffStatsViewProps(getToolCallDiffStats(block, liveDiff && !exportMode), t, "tool", !exportMode);
	const projection = projectToolCallBlock(block, exportMode);
	const label = useToolCallLabel(block, aliased);
	const pluginSlot = useToolCallPluginSlot(block.toolName);
	const backgroundTask = useToolCallBackgroundTask(block.toolCallId, projection.shellCommand);
	const expansion = useToolCallExpansion(exportMode, block.toolCallId);
	const timing = useToolCallTiming(block, exportMode);
	const approvedPlan = approvedPlanOf(block, exportMode);

	if (approvedPlan) return <PlanEntryCard plan={approvedPlan} />;
	if (pluginSlot) {
		return <PluginToolCallContent block={block} mdIntro={projection.mdIntro} pluginSlot={pluginSlot} />;
	}

	return (
		<ToolCall.Root
			canExpand={projection.canExpand}
			expanded={expansion.expanded}
			exportMode={exportMode}
			panelId={expansion.panelId}
			onToggle={expansion.onToggle}
		>
			<ToolCall.Frame>
				<ToolCall.Trigger>
					<ToolActivityIcon block={block} exportMode={exportMode} />
					{projection.skillName ? (
						<ToolCall.SkillBadge title={projection.skillName}>
							<span className="truncate">{projection.skillName}</span>
						</ToolCall.SkillBadge>
					) : null}
					{projection.mcpServer ? (
						<ToolCall.Server title={projection.mcpServer}>
							<span className="truncate">{`MCP · ${projection.mcpServer}`}</span>
						</ToolCall.Server>
					) : null}
					<ToolCall.Name>{label.name}</ToolCall.Name>
					{label.detail ? (
						label.detailTitle ? (
							<ToolPathTooltip path={label.detailTitle} exportMode={exportMode}>
								<ToolCall.Detail code={label.detailIsCode}>{label.detail}</ToolCall.Detail>
							</ToolPathTooltip>
						) : (
							<ToolCall.Detail title={label.detail} code={label.detailIsCode}>
								{label.detail}
							</ToolCall.Detail>
						)
					) : null}
					{label.secondary ? (
						label.secondaryTitle ? (
							<ToolPathTooltip path={label.secondaryTitle} exportMode={exportMode}>
								<ToolCall.Secondary code={label.secondaryIsCode}>{label.secondary}</ToolCall.Secondary>
							</ToolPathTooltip>
						) : (
							<ToolCall.Secondary title={label.secondary} code={label.secondaryIsCode}>
								{label.secondary}
							</ToolCall.Secondary>
						)
					) : null}
					{diff ? <ToolCall.DiffStats {...diff} /> : null}
					{projection.isPending && projection.currentPhase ? (
						<ToolCall.Phase>{projection.currentPhase}</ToolCall.Phase>
					) : null}
					{timing.badgeAvailable && timing.badgeLabel ? (
						<ToolCall.Badge>{timing.badgeLabel}</ToolCall.Badge>
					) : null}
					<ToolCall.Chevron />
				</ToolCall.Trigger>
				<ToolCall.Content>
					{/* 折叠动画在空闲时才卸载子树；大正文需要在关闭时立即释放。 */}
					{(expansion.expanded || exportMode || !historyToolText(block)) && (
						<ToolCallContent block={block} exportMode={exportMode} backgroundTask={backgroundTask} />
					)}
				</ToolCall.Content>
			</ToolCall.Frame>
		</ToolCall.Root>
	);
}

function ExpandedHistoryContent(props: Parameters<typeof ToolCallContent>[0]) {
	// 阶段行由父级控制，收起时子树仍可能处于折叠动画中。直接嵌入的详情默认已展开。
	const [expanded] = useExpansion(`row:${props.block.toolCallId}`, true);
	return expanded ? <ToolCallContent {...props} /> : null;
}

/** 阶段行展开态：展示工具名与入参，并完整保留原始输出视图。 */
export function EmbeddedToolCallBlockView({
	block,
	exportMode = false,
	aliased = false,
}: ToolCallBlockProps): JSX.Element {
	const projection = projectToolCallBlock(block, exportMode);
	const pluginSlot = useToolCallPluginSlot(block.toolName);
	const backgroundTask = useToolCallBackgroundTask(block.toolCallId, projection.shellCommand);
	const approvedPlan = approvedPlanOf(block, exportMode);

	if (approvedPlan) return <PlanEntryCard plan={approvedPlan} />;
	if (pluginSlot) {
		return <PluginToolCallContent block={block} mdIntro={projection.mdIntro} pluginSlot={pluginSlot} />;
	}
	return (
		<ToolCall.Embedded>
			{block.toolName !== CODEMODE_TOOL && <EmbeddedToolCallDetails
				block={block}
				aliased={aliased}
				hasShellCommand={projection.shellCommand !== null}
			/>}
			{!exportMode && historyToolText(block) ? (
				<ExpandedHistoryContent block={block} exportMode={exportMode} backgroundTask={backgroundTask} />
			) : (
				<ToolCallContent block={block} exportMode={exportMode} backgroundTask={backgroundTask} />
			)}
		</ToolCall.Embedded>
	);
}

export { ToolCallBlockViewHost as ToolCallBlockView };
