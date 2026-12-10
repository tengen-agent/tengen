import { Button } from "@shared/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@shared/components/ui/popover";
import { formatUsdCost } from "@shared/lib/format-cost";
import { ScrollFade } from "@tengen-agent/theme-ui/shared";
import { cn, FROSTED_SURFACE_CLASS } from "@tengen-agent/ui/utils";
import { aggregatePromptCacheUsage, type Usage } from "@tengen/ai/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

interface MessageTokenUsageProps {
	usages: readonly Usage[];
	sessionUsages?: readonly Usage[];
}

type TokenUsageScope = "session" | "message";

interface TokenUsageDetails {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	promptTokens: number;
	modelCalls: number;
	tokenHitRate: number | null;
	readCallCoverage: number | null;
	writeCallCoverage: number | null;
	diagnosedCalls: number;
	latestPromptCache: NonNullable<Usage["promptCache"]> | null;
	/** 按模型单价估算的花费（美元）；所选范围内没有任何计价时为 null。 */
	cost: UsageCost | null;
}

interface UsageCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export function MessageTokenUsage({ usages, sessionUsages = usages }: MessageTokenUsageProps): JSX.Element | null {
	const { t, i18n } = useTranslation("chat");
	const [scope, setScope] = useState<TokenUsageScope>("session");
	const selectedUsages = scope === "session" ? sessionUsages : usages;
	const details = useMemo(() => calculateTokenUsageDetails(selectedUsages), [selectedUsages]);
	const language = i18n.resolvedLanguage ?? i18n.language;
	const numberFormatter = useMemo(() => new Intl.NumberFormat(language), [language]);
	const percentFormatter = useMemo(
		() =>
			new Intl.NumberFormat(language, {
				style: "percent",
				maximumFractionDigits: 1,
			}),
		[language],
	);
	const [detailsExpanded, setDetailsExpanded] = useState(false);
	const [open, setOpen] = useState(false);
	const contentRef = useRef<HTMLDivElement>(null);

	// 面板锚定在消息操作栏上：消息列表滚动时锚点会移走，关闭浮层比滞留悬空更自然。
	useEffect(() => {
		if (!open) return;
		const closeOnOutsideScroll = (event: Event) => {
			const target = event.target;
			if (target instanceof Node && contentRef.current?.contains(target)) return;
			setOpen(false);
		};
		window.addEventListener("scroll", closeOnOutsideScroll, true);
		return () => window.removeEventListener("scroll", closeOnOutsideScroll, true);
	}, [open]);

	useEffect(() => {
		if (!open) setDetailsExpanded(false);
	}, [open]);

	if (!details) return null;
	const title =
		scope === "session"
			? t("messageList.tokenUsage.sessionTitle")
			: t("messageList.tokenUsage.messageTitle");
	const latestPromptCache = details.latestPromptCache;
	const prefixStatus = latestPromptCache?.prefixStatus
		? {
				initial: t("messageList.tokenUsage.prefixStatuses.initial"),
				extended: t("messageList.tokenUsage.prefixStatuses.extended"),
				changed: t("messageList.tokenUsage.prefixStatuses.changed"),
				unknown: t("messageList.tokenUsage.prefixStatuses.unknown"),
			}[latestPromptCache.prefixStatus]
		: null;
	const changedSegments = latestPromptCache?.changedSegments
		?.map((segment) => {
			switch (segment) {
				case "stable-system":
					return t("messageList.tokenUsage.prefixSegments.stableSystem");
				case "volatile-system":
					return t("messageList.tokenUsage.prefixSegments.volatileSystem");
				case "tools":
					return t("messageList.tokenUsage.prefixSegments.tools");
				case "messages":
					return t("messageList.tokenUsage.prefixSegments.messages");
			}
		})
		.join(t("messageList.tokenUsage.segmentSeparator"));
	const changeLabels = {
		added: t("messageList.tokenUsage.changeKinds.added"),
		removed: t("messageList.tokenUsage.changeKinds.removed"),
		changed: t("messageList.tokenUsage.changeKinds.changed"),
		reordered: t("messageList.tokenUsage.changeKinds.reordered"),
	};
	const formatDefinitionChanges = (
		changes: NonNullable<NonNullable<Usage["promptCache"]>["changedTools"]> | undefined,
	) =>
		changes
			?.map(({ id, change }) =>
				t("messageList.tokenUsage.definitionChange", { id, change: changeLabels[change] }),
			)
			.join(t("messageList.tokenUsage.segmentSeparator"));
	const changedPromptBlocks = formatDefinitionChanges(latestPromptCache?.changedSystemPromptBlocks);
	const changedTools = formatDefinitionChanges(latestPromptCache?.changedTools);

	const parts = [
		{
			key: "uncachedInput",
			label: t("messageList.tokenUsage.uncachedInput"),
			value: details.input,
			cost: details.cost?.input ?? 0,
		},
		{
			key: "cacheRead",
			label: t("messageList.tokenUsage.cacheRead"),
			value: details.cacheRead,
			cost: details.cost?.cacheRead ?? 0,
		},
		{
			key: "cacheWrite",
			label: t("messageList.tokenUsage.cacheWrite"),
			value: details.cacheWrite,
			cost: details.cost?.cacheWrite ?? 0,
		},
		{
			key: "output",
			label: t("messageList.tokenUsage.output"),
			value: details.output,
			cost: details.cost?.output ?? 0,
		},
	] as const;
	const partsTotal = parts.reduce((sum, part) => sum + part.value, 0);

	const hitRateText =
		details.tokenHitRate === null
			? t("messageList.tokenUsage.unavailable")
			: percentFormatter.format(details.tokenHitRate);

	/** 覆盖率与前缀诊断只对开发者有意义，默认折叠避免干扰普通用户。 */
	const developerRows: readonly (readonly [string, string])[] = [
		[
			t("messageList.tokenUsage.readCoverage"),
			details.readCallCoverage === null
				? t("messageList.tokenUsage.unavailable")
				: percentFormatter.format(details.readCallCoverage),
		],
		[
			t("messageList.tokenUsage.writeCoverage"),
			details.readCallCoverage !== null && details.readCallCoverage > 0 && details.writeCallCoverage === 0
				? t("messageList.tokenUsage.readOnlyReporting")
				: details.writeCallCoverage === null
					? t("messageList.tokenUsage.unavailable")
					: percentFormatter.format(details.writeCallCoverage),
		],
		...(latestPromptCache
			? ([
					[
						t("messageList.tokenUsage.diagnosticCoverage"),
						`${numberFormatter.format(details.diagnosedCalls)}/${numberFormatter.format(details.modelCalls)}`,
					],
					[
						t("messageList.tokenUsage.stableSystemChars"),
						numberFormatter.format(latestPromptCache.stableSystemPromptLength),
					],
					[
						t("messageList.tokenUsage.volatileSystemChars"),
						numberFormatter.format(latestPromptCache.volatileSystemPromptLength),
					],
					[
						t("messageList.tokenUsage.historyMessages"),
						numberFormatter.format(latestPromptCache.historyPrefixMessages),
					],
					[t("messageList.tokenUsage.toolCount"), numberFormatter.format(latestPromptCache.toolCount)],
					...(prefixStatus ? [[t("messageList.tokenUsage.prefixStatus"), prefixStatus] as const] : []),
					...(changedSegments
						? [[t("messageList.tokenUsage.changedSegments"), changedSegments] as const]
						: []),
					...(changedPromptBlocks
						? [[t("messageList.tokenUsage.changedPromptBlocks"), changedPromptBlocks] as const]
						: []),
					...(changedTools ? [[t("messageList.tokenUsage.changedTools"), changedTools] as const] : []),
					[t("messageList.tokenUsage.prefixHash"), latestPromptCache.cachePrefixHash],
				] as const)
			: []),
	];

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					className="text-muted-foreground/45 hover:text-muted-foreground data-[state=open]:text-muted-foreground"
					aria-label={t("messageList.tokenUsage.trigger")}
				>
					<span className="icon-[solar--chart-square-linear] h-3.5 w-3.5" aria-hidden />
				</Button>
			</PopoverTrigger>
			<PopoverContent
				ref={contentRef}
				side="top"
				align="start"
				sideOffset={8}
				collisionPadding={12}
				aria-label={title}
				// 焦点留在浮层容器上，不落到第一个范围按钮：免得一打开就带着焦点环。
				onOpenAutoFocus={(event) => event.preventDefault()}
				className={cn(
					"max-h-[min(420px,calc(100vh-120px))] w-[min(320px,calc(100vw-24px))] gap-3 overflow-hidden p-3.5",
					FROSTED_SURFACE_CLASS,
				)}
			>
				<div
					role="group"
					aria-label={t("messageList.tokenUsage.scopeLabel")}
					className="flex shrink-0 rounded-full bg-muted p-0.5 dark:bg-card"
				>
					{(["session", "message"] as const).map((value) => (
						<button
							key={value}
							type="button"
							aria-pressed={scope === value}
							onClick={() => setScope(value)}
							className={cn(
								"h-6 flex-1 rounded-full text-[11px] transition-colors",
								scope === value
									? "bg-background font-medium text-foreground dark:bg-accent"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{t(`messageList.tokenUsage.${value}`)}
						</button>
					))}
				</div>
				<div className="flex shrink-0 items-baseline justify-between gap-2 px-0.5">
					<span className="truncate text-[12px] font-semibold text-foreground">{title}</span>
					<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
						{t("messageList.tokenUsage.modelCalls", { count: details.modelCalls })}
					</span>
				</div>
				<ScrollFade edges="both" fadeSize={16} className="-mx-1 -mb-1 min-h-0 flex-1 overflow-y-auto px-1 pb-1">
					<div className="flex flex-col gap-3">
						<div className="flex items-end justify-between gap-4 px-0.5">
							<div className="flex min-w-0 flex-col gap-1">
								<span className="text-[11px] text-muted-foreground">
									{t("messageList.tokenUsage.cacheHitRate")}
								</span>
								<span
									className="text-[28px] leading-none font-semibold tracking-tight tabular-nums"
									style={{ color: SEGMENT_COLORS[1] }}
								>
									{hitRateText}
								</span>
							</div>
							<div className="flex shrink-0 flex-col items-end gap-1">
								<span className="text-[11px] text-muted-foreground">{t("messageList.tokenUsage.total")}</span>
								<span
									className="text-[20px] leading-none font-semibold tracking-tight tabular-nums text-foreground"
									title={numberFormatter.format(details.totalTokens)}
								>
									{formatCompactTokens(details.totalTokens)}
								</span>
							</div>
						</div>
						<div className="flex flex-col gap-1.5 px-0.5">
							<div className="flex h-6 gap-0.5" aria-hidden>
								{parts.map((part, index) =>
									part.value > 0 ? (
										<span
											key={part.key}
											className="h-full min-w-1 rounded-md"
											style={{
												width: `${partsTotal > 0 ? (part.value / partsTotal) * 100 : 0}%`,
												backgroundColor: SEGMENT_COLORS[index],
											}}
										/>
									) : null,
								)}
							</div>
							<div className="flex items-center justify-between gap-3 text-[11px] tabular-nums text-muted-foreground">
								<span title={numberFormatter.format(details.promptTokens)}>
									{t("messageList.tokenUsage.prompt")} {formatCompactTokens(details.promptTokens)}
								</span>
								{details.cost ? (
									<span title={t("messageList.tokenUsage.costHint")}>
										{t("messageList.tokenUsage.cost")} {formatUsdCost(details.cost.total, language)}
									</span>
								) : null}
							</div>
						</div>
						<dl className="grid grid-cols-2 gap-1.5">
							{parts.map((part, index) => (
								<div key={part.key} className="flex flex-col gap-1 rounded-lg bg-muted/70 px-2.5 py-2 dark:bg-card">
									<dt className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
										<span
											className="h-2 w-2 shrink-0 rounded-xs"
											style={{ backgroundColor: SEGMENT_COLORS[index] }}
											aria-hidden
										/>
										<span className="truncate">{part.label}</span>
									</dt>
									<dd
										className="text-[15px] leading-none font-semibold tabular-nums text-foreground"
										title={numberFormatter.format(part.value)}
									>
										{formatCompactTokens(part.value)}
									</dd>
									{part.cost > 0 ? (
										<dd className="text-[11px] leading-none tabular-nums text-muted-foreground">
											{formatUsdCost(part.cost, language)}
										</dd>
									) : null}
								</div>
							))}
						</dl>
						<div className="flex flex-col gap-1.5 px-0.5">
							<button
								type="button"
								className="-mx-1 flex items-center gap-1 self-start rounded-lg px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
								aria-expanded={detailsExpanded}
								onClick={() => setDetailsExpanded((expanded) => !expanded)}
							>
								<span
									className={cn(
										"icon-[solar--alt-arrow-right-linear] h-3.5 w-3.5 transition-transform",
										detailsExpanded && "rotate-90",
									)}
									aria-hidden
								/>
								{t("messageList.tokenUsage.moreParameters")}
							</button>
							{detailsExpanded ? (
								<dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 text-[11px]">
									{developerRows.map(([label, value]) => (
										<div key={label} className="contents">
											<dt className="truncate text-muted-foreground" title={label}>
												{label}
											</dt>
											<dd className="max-w-36 truncate text-right tabular-nums text-foreground" title={value}>
												{value}
											</dd>
										</div>
									))}
								</dl>
							) : null}
						</div>
					</div>
				</ScrollFade>
			</PopoverContent>
		</Popover>
	);
}

/**
 * Token 计数按 K/M 收敛，避免面板里出现整串数字；零值用占位符表示「本轮没有这部分消耗」。
 * 千位以下保留原值，精确数字通过 title 保留。
 */
export function formatCompactTokens(value: number): string {
	if (value === 0) return "--";
	const trim = (scaled: number, suffix: string) =>
		`${scaled.toFixed(1).replace(/\.0$/, "")}${suffix}`;
	if (Math.abs(value) >= 1_000_000) return trim(value / 1_000_000, "M");
	if (Math.abs(value) >= 1_000) return trim(value / 1_000, "K");
	return String(value);
}

/** 与上下文构成条共用主题色板，保持等亮度、只靠色相区分。 */
const SEGMENT_COLORS = [
	"var(--context-segment-1)",
	"var(--context-segment-2)",
	"var(--context-segment-3)",
	"var(--context-segment-4)",
] as const;

export function calculateTokenUsageDetails(usages: readonly Usage[]): TokenUsageDetails | null {
	if (usages.length === 0) return null;
	const promptCache = aggregatePromptCacheUsage(usages);
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let totalTokens = 0;
	let diagnosedCalls = 0;
	const cost: UsageCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let latestPromptCache: NonNullable<Usage["promptCache"]> | null = null;
	for (const usage of usages) {
		input += usage.input;
		output += usage.output;
		cacheRead += usage.cacheRead;
		cacheWrite += usage.cacheWrite;
		totalTokens += usage.totalTokens;
		// 早期持久化的 usage 可能没有 cost。
		cost.input += usage.cost?.input ?? 0;
		cost.output += usage.cost?.output ?? 0;
		cost.cacheRead += usage.cost?.cacheRead ?? 0;
		cost.cacheWrite += usage.cost?.cacheWrite ?? 0;
		cost.total += usage.cost?.total ?? 0;
		if (usage.promptCache) {
			diagnosedCalls += 1;
			latestPromptCache = usage.promptCache;
		}
	}
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		promptTokens: promptCache.promptTokens,
		modelCalls: promptCache.calls,
		tokenHitRate: promptCache.tokenHitRate,
		readCallCoverage: promptCache.readCallCoverage,
		writeCallCoverage: promptCache.writeCallCoverage,
		diagnosedCalls,
		latestPromptCache,
		cost: cost.total > 0 ? cost : null,
	};
}
