import { ExecutionIcon, type ExecutionIconKind } from "./ExecutionIcon";
import type { JSX, ReactNode } from "react";
import { useEffect, useState } from "react";
import { PROCESS_ICON_TONE, PROCESS_TEXT_SIZE, PROCESS_TEXT_TONE } from "./process-typography";
import { ToolCallDiffStats, type ToolCallDiffStatsProps } from "./ToolCallDiffStats";

/**
 * 逐字符入场改为纯 CSS：原来每个字符一个 motion.span，流式全程 JS 每帧写内联
 * style + 触发样式重算；CSS animation-delay 错峰能给出一模一样的画面，主线程零参与。
 *
 * 只动 opacity 和 transform：早先每个字符还带一段 blur(6px)→0，流式全程有几十个滤镜
 * 动画同时在跑，每一帧都要重新栅格化；毛玻璃窗口上这类每帧重绘代价很高。
 */
const STREAM_CHAR_CSS = `
@keyframes stream-char-in {
	from { opacity: 0; transform: translateY(3px); }
	to { opacity: 1; transform: translateY(0); }
}
.stream-char {
	display: inline-block;
	white-space: pre;
	animation: stream-char-in 420ms cubic-bezier(0.25, 0.1, 0.25, 1) both;
}
`;

export interface AssistantMessageFoldChip {
	readonly kind: "skill" | "mcp" | "error" | "more";
	readonly label: string;
}

export interface AssistantMessageFoldMetric {
	readonly kind: "duration" | "tool" | "shell" | "codemode" | "subagent" | "thinking";
	readonly icon: string;
	readonly value?: string;
	readonly label: string;
}

export interface AssistantMessageFoldLabels {
	streamingFold: (elapsed: number) => string;
	waitingFold: (elapsed: number) => string;
	expandFold: (count: number) => string;
	collapseFold: (count: number) => string;
	doneFold?: string;
}

function foldChipClassName(kind: AssistantMessageFoldChip["kind"]): string {
	switch (kind) {
		case "skill":
			return "border border-primary/25 bg-primary/10 text-primary";
		case "mcp":
			return "border border-border/60 bg-muted/60 text-foreground/80";
		case "error":
			return "bg-amber-500/15 text-amber-400";
		case "more":
			return "bg-muted/50 text-muted-foreground/75";
	}
}

export interface ProcessSummaryMetricsProps {
	readonly metrics: readonly AssistantMessageFoldMetric[];
	readonly size?: "default" | "compact";
	readonly className?: string;
}

/** 过程摘要指标行（图标 + 数字）：总过程与子过程共用同一视觉与无障碍口径。 */
export function ProcessSummaryMetrics({
	metrics,
	size = "default",
	className,
}: ProcessSummaryMetricsProps): JSX.Element | null {
	if (metrics.length === 0) return null;
	const isCompact = size === "compact";
	return (
		<span
			className={`${
				isCompact
					? `flex shrink-0 items-center gap-2 tabular-nums ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.secondary}`
					: `flex min-w-0 items-center gap-2.5 overflow-hidden text-[12px] tabular-nums ${PROCESS_TEXT_TONE.secondary}`
			}${className ? ` ${className}` : ""}`}
		>
			{metrics.map((metric) => (
				<span
					key={metric.kind}
					title={metric.label}
					aria-label={metric.label}
					className="inline-flex shrink-0 items-center gap-1"
				>
					<span
						aria-hidden="true"
						className={`${metric.icon} shrink-0 ${
							isCompact ? `h-3 w-3 ${PROCESS_ICON_TONE}` : `h-3.5 w-3.5 ${PROCESS_ICON_TONE}`
						}`}
					/>
					{metric.value ? <span>{metric.value}</span> : null}
				</span>
			))}
		</span>
	);
}

export interface ProcessSummaryChipsProps {
	readonly chips: readonly AssistantMessageFoldChip[];
	readonly className?: string;
}

/** 过程摘要能力/异常胶囊（异常、技能、MCP、+N）：总过程与子过程共用。 */
export function ProcessSummaryChips({ chips, className }: ProcessSummaryChipsProps): JSX.Element | null {
	if (chips.length === 0) return null;
	return (
		<span className={`flex min-w-0 items-center gap-1${className ? ` ${className}` : ""}`}>
			{chips.map((chip, index) => (
				<span
					key={`${chip.kind}-${index}-${chip.label}`}
					title={chip.label}
					className={`conversation-detail-badge rounded-full ${foldChipClassName(chip.kind)}`}
				>
					<span className="truncate">{chip.label}</span>
				</span>
			))}
		</span>
	);
}

function useElapsedSeconds(startedAt: number | undefined, active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	if (!startedAt) return 0;
	return Math.max(0, Math.floor((now - startedAt) / 1000));
}

export function AssistantMessageFold({
	state,
	count,
	expanded,
	startedAt,
	waitingForFirstActivity = false,
	activity,
	onToggle,
	exportPanelId,
	labels,
	metrics,
	summaryParts,
	chips,
	diff,
	hasError: _hasError = false,
}: {
	state: "streaming" | "complete";
	count: number;
	expanded: boolean;
	startedAt?: number;
	waitingForFirstActivity?: boolean;
	activity?: { kind: ExecutionIconKind; active: boolean };
	onToggle: () => void;
	exportPanelId?: string;
	labels: AssistantMessageFoldLabels;
	metrics?: readonly AssistantMessageFoldMetric[];
	summaryParts?: readonly string[];
	chips?: readonly AssistantMessageFoldChip[];
	diff?: ToolCallDiffStatsProps;
	hasError?: boolean;
}): JSX.Element {
	const streaming = state === "streaming";
	const elapsedSeconds = useElapsedSeconds(startedAt, streaming);
	const kind = activity?.kind ?? (streaming ? "model" : "completed");
	const icon = (
		<ExecutionIcon
			kind={kind}
			active={streaming && (activity?.active ?? true)}
			className={`size-4 ${kind === "completed" ? "text-emerald-400" : kind === "error" ? "text-destructive" : "text-primary/70"}`}
		/>
	);
	if (streaming && waitingForFirstActivity) {
		return (
			<div className="mb-1 flex items-center gap-1.5">
				{icon}
				<span className="processing-shimmer text-[12px] font-medium">{labels.waitingFold(elapsedSeconds)}</span>
			</div>
		);
	}
	const collapsedLabel = labels.expandFold(count);
	const expandedLabel = labels.collapseFold(count);
	const primaryLabel = streaming ? labels.streamingFold(elapsedSeconds) : expanded ? expandedLabel : collapsedLabel;
	const hasMetrics = Boolean(metrics && metrics.length > 0);
	const hasSummary = Boolean(summaryParts && summaryParts.length > 0);
	const hasChips = Boolean(chips && chips.length > 0);

	return (
		<div className={streaming ? "mb-2.5" : expanded ? "mb-1" : "mb-3"}>
			<button
				type="button"
				onClick={onToggle}
				disabled={streaming}
				data-export-toggle={exportPanelId}
				data-export-label-collapsed={collapsedLabel}
				data-export-label-expanded={expandedLabel}
				aria-expanded={streaming ? undefined : expanded}
				className={streaming
					? "mb-2 flex w-full min-w-0 items-center gap-1.5 text-left"
					: "group -mx-2 flex w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted/40"}
			>
				{icon}
				<span
					data-export-toggle-label=""
					className={`min-w-0 truncate text-[12px] font-medium ${streaming ? "processing-shimmer" : "text-foreground/85"}`}
				>
					{primaryLabel}
				</span>
				{hasMetrics ? (
					<ProcessSummaryMetrics metrics={metrics!} />
				) : hasSummary ? (
					<span className={`min-w-0 truncate text-[12px] tabular-nums ${PROCESS_TEXT_TONE.secondary}`}>
						{summaryParts!.map((part, index) => (
							<span key={`${index}-${part}`}>
								<span className="mx-1.5 text-muted-foreground/35">·</span>
								<span>{part}</span>
							</span>
						))}
					</span>
				) : null}
				{diff ? <ToolCallDiffStats {...diff} /> : null}
				{hasChips ? <ProcessSummaryChips chips={chips!} /> : null}
				{!streaming ? (
					<span
						aria-hidden="true"
						className={`icon-[solar--alt-arrow-right-linear] ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground/45 transition-transform duration-200 group-hover:text-muted-foreground/80 ${expanded ? "rotate-90" : ""}`}
					/>
				) : null}
			</button>
			<div className={streaming ? "h-px w-full bg-border/50" : "mt-1 h-px w-full bg-border/40"} aria-hidden="true" />
		</div>
	);
}

export function StreamingIndicator({ phrases }: { phrases: string[] }): JSX.Element {
	const list = Array.isArray(phrases) ? phrases : [];
	const [index, setIndex] = useState(0);
	const text = list[index] ?? "";
	const chars = Array.from(text);
	useEffect(() => {
		if (list.length <= 1) return;
		const revealMs = chars.length * 35 + 420;
		const timer = window.setTimeout(
			() => setIndex((value) => (value + 1) % list.length),
			revealMs + 1100,
		);
		return () => window.clearTimeout(timer);
	}, [index, list.length, chars.length]);
	return (
		<span className={`inline-flex text-[11px] font-medium ${PROCESS_TEXT_TONE.secondary}`} aria-label={text}>
			<style>{STREAM_CHAR_CSS}</style>
			{chars.map((character, characterIndex) => (
				<span
					key={`${index}-${characterIndex}`}
					aria-hidden
					className="stream-char"
					style={{ animationDelay: `${characterIndex * 35}ms` }}
				>
					{character}
				</span>
			))}
		</span>
	);
}

export function AssistantMessageStreamingStatus({ label }: { readonly label: string }): JSX.Element {
	return (
		<>
			<span className="tengen-live-dot h-1.5 w-1.5 rounded-full bg-primary/60" />
			<span className={`text-[11px] ${PROCESS_TEXT_TONE.secondary}`}>{label}</span>
		</>
	);
}

export function AssistantMessagePredictingStatus({ label }: { readonly label: string }): JSX.Element {
	return <span className="processing-shimmer text-[11px] font-medium">{label}</span>;
}

export function AssistantMessageProcessContainer({
	children,
	completedLabel: _completedLabel,
}: {
	readonly children: ReactNode;
	readonly completedLabel?: string;
}): JSX.Element {
	return (
		<div className="mb-3 flex flex-col gap-1.5 border-b border-border/40 pb-2.5 pt-1">
			{children}
		</div>
	);
}

export const AssistantMessage = {
	Fold: AssistantMessageFold,
	ProcessContainer: AssistantMessageProcessContainer,
	StreamingStatus: AssistantMessageStreamingStatus,
	PredictingStatus: AssistantMessagePredictingStatus,
	StreamingIndicator,
} as const;
