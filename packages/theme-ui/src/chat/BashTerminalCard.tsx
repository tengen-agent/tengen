import { Slot } from "radix-ui";
import {
	createContext,
	forwardRef,
	type ComponentPropsWithoutRef,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { AnsiTerminalText } from "./AnsiTerminalText";
import {
	type AnsiSegment,
	hasAnsiEscape,
	joinAnsiSegmentLines,
	parseAnsiSegments,
	sliceAnsiSegmentsByChars,
	splitAnsiSegmentsByLine,
	stripAnsiText,
} from "./ansi-parser";

export { stripAnsiText };

export type BashTerminalStatus = "pending" | "success" | "error" | "cancelled";

export interface BashTerminalLabels {
	readonly metaDescription: string;
	readonly executing: string;
	readonly meta: string;
	readonly outputTitle?: string;
	readonly outputErrorBadge?: string;
	readonly outputLiveBadge?: string;
	readonly linesCount?: (count: number) => string;
	readonly expandCommand?: (count: number) => string;
	readonly collapseCommand?: string;
	readonly expandOutput?: (count: number) => string;
	readonly collapseOutput?: string;
	readonly expand?: string;
	readonly collapse?: string;
}

const COMMAND_COLLAPSE_LINE_LIMIT = 3;
const COMMAND_COLLAPSE_CHAR_LIMIT = 260;
const OUTPUT_COLLAPSE_LINE_LIMIT = 6;
const OUTPUT_COLLAPSE_CHAR_LIMIT = 400;
const OUTPUT_PREVIEW_LINES = 3;
const OUTPUT_ERROR_TAIL_LINES = 4;

interface BashTerminalContextValue {
	readonly command: string;
	readonly result?: string;
	readonly streamingOutput?: string;
	readonly status: BashTerminalStatus;
	readonly isError?: boolean;
	readonly startedAt?: number;
	readonly durationMs?: number;
	readonly startedAtLabel?: string;
	readonly durationLabel?: string;
	readonly phasesLabel?: string;
	readonly headerLabel: string;
	readonly autoCollapseLongOutput?: boolean;
	readonly labels: BashTerminalLabels;
}

const BashTerminalContext = createContext<BashTerminalContextValue | null>(null);

export interface BashTerminalRootProps extends BashTerminalContextValue {
	readonly children: ReactNode;
}

export function BashTerminalRoot({ children, ...value }: BashTerminalRootProps): JSX.Element {
	return <BashTerminalContext.Provider value={value}>{children}</BashTerminalContext.Provider>;
}

function useBashTerminalContext(part: string): BashTerminalContextValue {
	const context = useContext(BashTerminalContext);
	if (!context) throw new Error(`${part} must be used within BashTerminal.Root`);
	return context;
}

export interface BashTerminalPrimitiveProps extends ComponentPropsWithoutRef<"div"> {
	readonly asChild?: boolean;
}

function createPrimitive(displayName: string, baseClassName: string) {
	const Primitive = forwardRef<HTMLDivElement, BashTerminalPrimitiveProps>(function Primitive(
		{ asChild = false, className, ...props },
		forwardedRef,
	) {
		const Comp = asChild ? Slot.Root : "div";
		return (
			<Comp
				ref={forwardedRef}
				className={`${baseClassName}${className ? ` ${className}` : ""}`}
				{...props}
			/>
		);
	});
	Primitive.displayName = displayName;
	return Primitive;
}

export const BashTerminalCard = createPrimitive(
	"BashTerminal.Card",
	"group/term min-w-0 max-w-full overflow-hidden rounded-xl border border-border/50 bg-card/40",
);
export const BashTerminalHeader = createPrimitive(
	"BashTerminal.Header",
	"flex items-center gap-2 border-b border-border/40 bg-muted/25 px-3 py-1.5",
);
export const BashTerminalCopyAction = createPrimitive(
	"BashTerminal.CopyAction",
	"flex shrink-0 items-center gap-1 opacity-80 transition-opacity group-hover/term:opacity-100",
);

export function BashTerminalStatusDot(): JSX.Element {
	const { isError, status } = useBashTerminalContext("BashTerminal.StatusDot");
	const pending = status === "pending";
	const failed = status === "error" || isError === true;
	return (
		<span
			className={`h-1.5 w-1.5 shrink-0 rounded-full ${
				failed
					? "bg-destructive/80"
					: pending
						? "tengen-live-dot bg-primary/70"
						: "bg-emerald-400/80"
			}`}
		/>
	);
}

export function BashTerminalHeaderLabel(): JSX.Element {
	const { headerLabel } = useBashTerminalContext("BashTerminal.HeaderLabel");
	return <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground/80">{headerLabel}</span>;
}

function splitLines(text: string): string[] {
	return text.replace(/\r\n/g, "\n").split("\n");
}

export function BashTerminalCommand(): JSX.Element {
	const { autoCollapseLongOutput = true, command, labels, status } = useBashTerminalContext("BashTerminal.Command");
	const pending = status === "pending";
	const lines = splitLines(command);
	const isLong = lines.length > COMMAND_COLLAPSE_LINE_LIMIT || command.length > COMMAND_COLLAPSE_CHAR_LIMIT;
	const [expanded, setExpanded] = useState(!autoCollapseLongOutput || !isLong);

	useEffect(() => {
		if (!autoCollapseLongOutput) setExpanded(true);
	}, [autoCollapseLongOutput]);

	const collapsed = isLong && !expanded;
	const displayCommand = collapsed
		? lines.length > COMMAND_COLLAPSE_LINE_LIMIT
			? `${lines.slice(0, COMMAND_COLLAPSE_LINE_LIMIT).join("\n")}…`
			: `${command.slice(0, COMMAND_COLLAPSE_CHAR_LIMIT)}…`
		: command;

	const expandText = labels.expandCommand
		? labels.expandCommand(lines.length)
		: `Expand command (${lines.length} lines)`;
	const collapseText = labels.collapseCommand ?? "Collapse command";

	return (
		<div className="min-w-0">
			<div
				className={`overflow-auto px-3 py-2 font-mono text-[12px] leading-[1.55] ${
					collapsed ? "max-h-[96px]" : "max-h-[220px]"
				}`}
			>
				<div className="flex min-w-0">
					<span className="shrink-0 select-none pr-2 text-amber-400">$</span>
					<pre className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground/85">
						{displayCommand}
						{pending ? (
							<span
								className="ml-0.5 inline-block h-[1em] w-[0.5em] translate-y-[2px] bg-foreground/70 align-baseline"
								style={{ animation: "bash-cursor-blink 1s steps(1) infinite" }}
							/>
						) : null}
					</pre>
				</div>
			</div>
			{isLong ? (
				<div className="flex justify-center border-t border-border/30 bg-muted/15 px-2 py-0.5">
					<button
						type="button"
						onClick={() => setExpanded((value) => !value)}
						aria-expanded={expanded}
						className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground/75 transition-colors hover:bg-muted/50 hover:text-foreground"
					>
						<span
							className={`icon-[solar--alt-arrow-down-linear] h-3 w-3 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
						/>
						<span>{expanded ? collapseText : expandText}</span>
					</button>
				</div>
			) : null}
		</div>
	);
}

export function BashTerminalResult({ children }: { readonly children?: ReactNode }): JSX.Element | null {
	const {
		autoCollapseLongOutput = true,
		isError,
		labels,
		result,
		streamingOutput,
		status,
	} = useBashTerminalContext("BashTerminal.Result");
	const isStreaming = status === "pending" && Boolean(streamingOutput);
	const failed = status === "error" || isError === true;
	const activeOutput = isStreaming ? streamingOutput : status === "pending" ? undefined : result;
	const plainOutput = useMemo(() => (activeOutput ? stripAnsiText(activeOutput) : ""), [activeOutput]);
	const lines = useMemo(() => (activeOutput ? splitLines(plainOutput) : []), [activeOutput, plainOutput]);
	const lineCount = lines.length;
	const isLong = Boolean(
		!isStreaming &&
			activeOutput &&
			(lineCount > OUTPUT_COLLAPSE_LINE_LIMIT || plainOutput.length > OUTPUT_COLLAPSE_CHAR_LIMIT),
	);
	const [userToggledExpanded, setUserToggledExpanded] = useState<boolean | null>(null);
	const liveScrollRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);

	useEffect(() => {
		if (!autoCollapseLongOutput) setUserToggledExpanded(null);
	}, [autoCollapseLongOutput]);

	useEffect(() => {
		if (!isStreaming) {
			pinnedToBottomRef.current = true;
			return;
		}
		const container = liveScrollRef.current;
		if (!container || !pinnedToBottomRef.current) return;
		container.scrollTop = container.scrollHeight;
	}, [isStreaming, streamingOutput]);

	const expanded = !autoCollapseLongOutput ? true : (userToggledExpanded ?? !isLong);
	const showFull = !isLong || expanded;

	const previewContent = useMemo((): { readonly text?: string; readonly segments?: readonly AnsiSegment[] } => {
		if (!activeOutput || showFull) return { text: activeOutput };
		if (!hasAnsiEscape(activeOutput)) {
			if (failed) {
				const tail = lines.slice(-OUTPUT_ERROR_TAIL_LINES).join("\n");
				return { text: lineCount > OUTPUT_ERROR_TAIL_LINES ? `…\n${tail}` : tail };
			}
			if (lineCount > OUTPUT_PREVIEW_LINES) {
				return { text: `${lines.slice(0, OUTPUT_PREVIEW_LINES).join("\n")}\n…` };
			}
			return { text: `${activeOutput.slice(0, OUTPUT_COLLAPSE_CHAR_LIMIT)}…` };
		}

		const parsed = parseAnsiSegments(activeOutput);
		const segmentLines = splitAnsiSegmentsByLine(parsed);
		if (failed) {
			const tailSegments = joinAnsiSegmentLines(segmentLines.slice(-OUTPUT_ERROR_TAIL_LINES));
			return {
				segments:
					segmentLines.length > OUTPUT_ERROR_TAIL_LINES
						? [{ text: "…\n", style: null }, ...tailSegments]
						: tailSegments,
			};
		}
		if (segmentLines.length > OUTPUT_PREVIEW_LINES) {
			const headSegments = joinAnsiSegmentLines(segmentLines.slice(0, OUTPUT_PREVIEW_LINES));
			return { segments: [...headSegments, { text: "\n…", style: null }] };
		}
		return {
			segments: [...sliceAnsiSegmentsByChars(parsed, OUTPUT_COLLAPSE_CHAR_LIMIT), { text: "…", style: null }],
		};
	}, [activeOutput, failed, lineCount, lines, showFull]);

	if (!activeOutput) return null;

	const outputTitle = labels.outputTitle ?? "Output";
	const linesLabel = labels.linesCount ? labels.linesCount(lineCount) : `${lineCount} lines`;

	if (isStreaming) {
		const liveBadge = labels.outputLiveBadge ?? "Live";
		return (
			<div className="border-t border-border/40" data-bash-streaming-output="">
				<div className="flex items-center gap-2 bg-muted/20 px-3 py-1">
					<span className="text-[11px] font-medium text-muted-foreground/75">{outputTitle}</span>
					<span className="text-[11px] tabular-nums text-muted-foreground/50">· {linesLabel}</span>
					<span className="conversation-detail-badge rounded-full bg-primary/10 text-primary">
						<span className="tengen-live-dot h-1.5 w-1.5 rounded-full bg-primary/80" aria-hidden="true" />
						{liveBadge}
					</span>
					{children ? <div className="ml-auto flex shrink-0 items-center gap-1">{children}</div> : null}
				</div>
				<div
					ref={liveScrollRef}
					onScroll={() => {
						const container = liveScrollRef.current;
						if (!container) return;
						const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
						pinnedToBottomRef.current = distanceFromBottom <= 24;
					}}
					className="max-h-[240px] overflow-auto border-t border-border/30 px-3 py-2 font-mono text-[12px] leading-[1.55]"
				>
					<pre className="m-0 min-w-0 whitespace-pre-wrap break-words text-foreground/75">
						<AnsiTerminalText text={activeOutput} />
					</pre>
				</div>
			</div>
		);
	}

	const expandFullLabel = labels.expandOutput
		? labels.expandOutput(lineCount)
		: `Show full output (${lineCount} lines)`;
	const collapseFullLabel = labels.collapseOutput ?? "Collapse output";

	return (
		<div className="border-t border-border/40">
			<div className="flex items-center gap-2 bg-muted/20 px-3 py-1">
				<span className="text-[11px] font-medium text-muted-foreground/75">{outputTitle}</span>
				<span className="text-[11px] tabular-nums text-muted-foreground/50">· {linesLabel}</span>
				{failed && labels.outputErrorBadge ? (
					<span className="conversation-detail-badge rounded-full bg-destructive/15 text-destructive">
						{labels.outputErrorBadge}
					</span>
				) : null}
				{children ? <div className="ml-auto flex shrink-0 items-center gap-1">{children}</div> : null}
			</div>
			{showFull ? (
				<div className="max-h-[360px] overflow-auto border-t border-border/30 px-3 py-2 font-mono text-[12px] leading-[1.55]">
					<pre
						className={`m-0 min-w-0 whitespace-pre-wrap break-words ${
							failed ? "text-destructive/85" : "text-foreground/75"
						}`}
					>
						<AnsiTerminalText text={activeOutput} />
					</pre>
				</div>
			) : (
				<div className="border-t border-border/30 bg-muted/10 px-3 py-1.5 font-mono text-[11.5px] leading-[1.5]">
					<pre
						className={`m-0 min-w-0 whitespace-pre-wrap break-words ${
							failed ? "text-destructive/80" : "text-muted-foreground/70"
						}`}
					>
						<AnsiTerminalText text={previewContent.text} segments={previewContent.segments} />
					</pre>
				</div>
			)}
			{isLong ? (
				<div className="flex justify-center border-t border-border/30 bg-muted/15 px-2 py-0.5">
					<button
						type="button"
						onClick={() => setUserToggledExpanded(!expanded)}
						aria-expanded={expanded}
						className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground/75 transition-colors hover:bg-muted/50 hover:text-foreground"
					>
						<span
							className={`icon-[solar--alt-arrow-down-linear] h-3 w-3 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
						/>
						<span>{expanded ? collapseFullLabel : expandFullLabel}</span>
					</button>
				</div>
			) : null}
		</div>
	);
}

export function BashTerminalPendingStatus(): JSX.Element | null {
	const { labels, status } = useBashTerminalContext("BashTerminal.PendingStatus");
	if (status !== "pending") return null;
	return (
		<div className="flex items-center gap-1.5 border-t border-border/40 px-3 py-1.5 text-[10px] italic text-muted-foreground/55">
			<span className="icon-[solar--refresh-linear] h-3 w-3 animate-spin" />
			<span className="tool-call-shimmer-text">{labels.executing}</span>
		</div>
	);
}

export function BashTerminalMeta(): JSX.Element | null {
	const {
		durationLabel,
		durationMs,
		labels,
		phasesLabel,
		startedAt,
		startedAtLabel,
		status,
	} = useBashTerminalContext("BashTerminal.Meta");
	if (status === "pending" || startedAt === undefined) return null;
	return (
		<div
			className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 border-t border-border/40 px-3 py-1.5 text-[10px] text-muted-foreground/50"
			title={labels.metaDescription}
		>
			<span className="font-medium text-muted-foreground/60">{labels.meta}</span>
			<span className="tabular-nums">{startedAtLabel}</span>
			{durationMs !== undefined && durationLabel ? (
				<>
					<span className="text-muted-foreground/30">·</span>
					<span className="tabular-nums">{durationLabel}</span>
				</>
			) : null}
			{phasesLabel ? (
				<>
					<span className="text-muted-foreground/30">·</span>
					<span className="break-all">{phasesLabel}</span>
				</>
			) : null}
		</div>
	);
}

export function BashTerminalBackgroundTaskTail({
	children,
	taskId,
	status,
	tail,
}: {
	readonly children: ReactNode;
	readonly taskId: string;
	readonly status: string;
	readonly tail?: string;
}): JSX.Element {
	const tailRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const element = tailRef.current;
		if (element) element.scrollTop = element.scrollHeight;
	}, [tail, taskId, status]);
	return (
		<>
			{tail ? (
				<div
					ref={tailRef}
					className="max-h-[180px] overflow-auto border-t border-border/40 px-3 py-2 font-mono text-[12px] leading-[1.55]"
				>
					<pre className="m-0 min-w-0 whitespace-pre-wrap break-words text-foreground/75">
						<AnsiTerminalText text={tail} />
					</pre>
				</div>
			) : null}
			<div className="flex items-center gap-1.5 border-t border-border/40 px-3 py-1.5 text-[10px] italic text-muted-foreground/55">
				{children}
			</div>
		</>
	);
}

export const BashTerminal = {
	Root: BashTerminalRoot,
	Card: BashTerminalCard,
	Header: BashTerminalHeader,
	StatusDot: BashTerminalStatusDot,
	HeaderLabel: BashTerminalHeaderLabel,
	CopyAction: BashTerminalCopyAction,
	Command: BashTerminalCommand,
	Result: BashTerminalResult,
	PendingStatus: BashTerminalPendingStatus,
	Meta: BashTerminalMeta,
	BackgroundTaskTail: BashTerminalBackgroundTaskTail,
} as const;
