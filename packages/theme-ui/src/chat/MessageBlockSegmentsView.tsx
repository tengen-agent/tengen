import { motion } from "motion/react";
import type { Transition } from "motion/react";
import type { JSX, ReactNode } from "react";
import { memo, useId, useState } from "react";
import { CollapsePanel } from "../shared/CollapsePanel";
import { CopyIconButton } from "./CopyIconButton";
import { PROCESS_CHEVRON_TONE, PROCESS_TEXT_SIZE, PROCESS_TEXT_TONE } from "./process-typography";

/** Slide-up + fade for new message segments (not typewriter). */
const SEGMENT_INITIAL = { opacity: 0, y: 16 };
const SEGMENT_ANIMATE = { opacity: 1, y: 0 };
const SEGMENT_TRANSITION = {
	duration: 0.36,
	ease: [0.22, 1, 0.36, 1] as const,
} satisfies Transition;

export interface ToolCallGroupViewLabels {
	summary: string;
}

export interface ToolCallGroupViewProps {
	blockCount: number;
	summary: string;
	allDone: boolean;
	exportMode?: boolean;
	/** Force open (e.g. marketing story while tools stream in). */
	forceExpanded?: boolean;
	/** Expanded tool/thinking rows. */
	children: ReactNode;
}

export function ToolCallGroupView({
	blockCount,
	summary,
	allDone,
	exportMode = false,
	forceExpanded = false,
	children,
}: ToolCallGroupViewProps): JSX.Element {
	const [expanded, setExpanded] = useState(forceExpanded);
	const generatedId = useId();
	const panelId = exportMode ? `export-tool-group-${generatedId}` : undefined;
	const open = expanded || exportMode || forceExpanded;

	return (
		<div data-font-scope="process" className="min-w-0 w-full">
			<button
				type="button"
				onClick={() => setExpanded(!expanded)}
				data-export-toggle={panelId}
				aria-expanded={open}
				className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-muted/60"
			>
				<span className="conversation-detail-badge shrink-0 justify-center rounded bg-muted tabular-nums text-muted-foreground/60">
					{blockCount}
				</span>
				<span
					className={`min-w-0 truncate ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.primary} ${allDone ? "" : "tool-call-shimmer-text"}`}
				>
					{summary}
				</span>
				<span
					className={`icon-[solar--alt-arrow-right-linear] h-3.5 w-3.5 shrink-0 ${PROCESS_CHEVRON_TONE} transition-transform duration-200 ${open ? "rotate-90" : ""}`}
				/>
			</button>
			<CollapsePanel
				open={open}
				id={panelId}
				exportPanel={exportMode}
				hidden={exportMode && !expanded && !forceExpanded}
			>
				<div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 pb-1 pl-3">{children}</div>
			</CollapsePanel>
		</div>
	);
}

export interface SegmentShellProps {
	animateIn?: boolean;
	children: ReactNode;
}

export const SegmentShell = memo(function SegmentShell({
	animateIn = false,
	children,
}: SegmentShellProps): JSX.Element | null {
	if (!children) return null;
	// Always the same wrapper so flipping animateIn does not remount children
	// (that remount dumped the whole segment as one flash).
	return (
		<motion.div
			initial={animateIn ? SEGMENT_INITIAL : false}
			animate={SEGMENT_ANIMATE}
			transition={SEGMENT_TRANSITION}
		>
			{children}
		</motion.div>
	);
});

export interface ErrorBlockViewLabels {
	/** 一句人话的现象描述，如「请求太频繁了」。 */
	title: string;
	/** 一句建议，如「稍等片刻再发一次」。可省。 */
	hint?: string;
	/** 副标题补充，如「已自动重试 3 次」「重复出现 4 次」。可省。 */
	note?: string;
	showDetail: string;
	hideDetail: string;
	copy: string;
	copied: string;
}

export interface ErrorBlockViewProps {
	/** iconify 类名，如 "icon-[mdi--timer-sand]"。 */
	iconClass: string;
	labels: ErrorBlockViewLabels;
	/** provider 原文，只出现在折叠区。 */
	detail: string;
	/** 本地展开的诊断，不自动写入剪贴板。 */
	diagnostics?: string;
	/** 宿主单独生成的脱敏内容；未提供时不允许复制原文。 */
	copyDiagnostics?: string;
	expanded: boolean;
	onToggleExpanded: () => void;
	/** 需要用户离开对话去处理时给一个落点（配额、鉴权）。 */
	action?: { label: string; onClick: () => void };
	/** 卡片右上角的主操作，如「恢复」。pending 期间禁用并显示 pendingLabel。 */
	primaryAction?: {
		label: string;
		pendingLabel: string;
		title?: string;
		/** 不可用时仍显示正常文案，title 可说明禁用原因。 */
		disabled?: boolean;
		pending: boolean;
		onClick: () => void;
	};
	/** 导出态没有交互，原文直接展开。 */
	exportMode?: boolean;
}

/**
 * 对话流里的错误卡。刻意不用 destructive 红：这里绝大多数是限流 / 网络抖动一类
 * 的暂时性状况，红底红框会把每次抖动都渲染成事故。紧迫性交给图标、文案和动作
 * 按钮表达。分类与文案由调用方决定，本组件只负责呈现。
 */
export function ErrorBlockView({
	iconClass,
	labels,
	detail,
	diagnostics,
	copyDiagnostics,
	expanded,
	onToggleExpanded,
	action,
	primaryAction,
	exportMode = false,
}: ErrorBlockViewProps): JSX.Element {
	const generatedId = useId();
	const panelId = `error-detail-${generatedId}`;
	const open = expanded || exportMode;

	return (
		<div className="w-full rounded-xl border border-border/40 bg-secondary px-3 py-2.5 dark:bg-input-bar-bg">
			<div className="flex items-start gap-2.5">
				<span className={`${iconClass} mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/70`} />
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
						<span className="text-[13px] font-medium leading-[1.5] text-foreground/85">{labels.title}</span>
						{labels.note ? <span className="text-[12px] text-muted-foreground/60">{labels.note}</span> : null}
					</div>
					{labels.hint ? (
						<p className="mt-0.5 text-[12.5px] leading-[1.6] text-muted-foreground/80">{labels.hint}</p>
					) : null}
					<div className="mt-1.5 flex flex-wrap items-center gap-1">
						{action ? (
							<button
								type="button"
								onClick={action.onClick}
								className="inline-flex h-6 items-center rounded px-1.5 text-[12px] font-medium text-foreground/75 transition-colors hover:bg-muted/70 hover:text-foreground"
							>
								{action.label}
							</button>
						) : null}
						<button
							type="button"
							onClick={onToggleExpanded}
							data-export-toggle={exportMode ? panelId : undefined}
							aria-expanded={open}
							aria-controls={panelId}
							className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[12px] text-muted-foreground/60 transition-colors hover:bg-muted/70 hover:text-foreground/80"
						>
							<span
								className={`icon-[mdi--chevron-right] h-3.5 w-3.5 transition-transform duration-200 ${open ? "rotate-90" : ""}`}
							/>
							{open ? labels.hideDetail : labels.showDetail}
						</button>
						{copyDiagnostics && !exportMode ? (
							<CopyIconButton getText={() => copyDiagnostics} labels={{ label: labels.copy, copied: labels.copied }} />
						) : null}
					</div>
				</div>
				{primaryAction && !exportMode ? (
					<button
						type="button"
						onClick={primaryAction.onClick}
						disabled={primaryAction.pending || primaryAction.disabled}
						aria-busy={primaryAction.pending || undefined}
						title={primaryAction.title}
						data-error-primary-action=""
						className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2.5 text-[12px] font-medium text-foreground/80 transition-colors enabled:hover:border-border enabled:hover:bg-muted/70 enabled:hover:text-foreground disabled:opacity-60"
					>
						<span
							className={`h-3.5 w-3.5 ${primaryAction.pending ? "icon-[mdi--loading] animate-spin" : "icon-[mdi--play-outline]"}`}
							aria-hidden
						/>
						{primaryAction.pending ? primaryAction.pendingLabel : primaryAction.label}
					</button>
				) : null}
			</div>
			<CollapsePanel open={open} id={panelId} exportPanel={exportMode}>
				{diagnostics ? (
					<pre className="mt-2 overflow-auto rounded border border-border/50 bg-background/60 px-2 py-1.5 font-mono text-[11.5px] leading-[1.55] text-muted-foreground/75">
						{diagnostics}
					</pre>
				) : null}
				<pre className="mt-2 max-h-60 overflow-auto rounded border border-border/50 bg-background/60 px-2 py-1.5 font-mono text-[11.5px] leading-[1.55] text-muted-foreground/75">
					{detail}
				</pre>
			</CollapsePanel>
		</div>
	);
}
