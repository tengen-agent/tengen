import { Button } from "@tengen-agent/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@tengen-agent/ui/popover";
import { cn, FROSTED_SURFACE_CLASS } from "@tengen-agent/ui/utils";
import { AnimatePresence, motion } from "motion/react";
import { type JSX, useState } from "react";
import { ThemeSurface } from "../appearance/ThemeSurface";
import { ActivityStatusDot, ActivityStatusDotStyles, type ActivityStatusDotTone } from "../shared/ActivityStatusDot";
import { todoLabelSheenClassName, todoLabelSheenStyle } from "./TodoProgress";

export type BackgroundTasksStatusItemKind = "bash" | "subagent" | "mcp";

export interface BackgroundTasksStatusItem {
	readonly kind: BackgroundTasksStatusItemKind;
	readonly id: string;
	readonly title: string;
	readonly titleIsCode?: boolean;
	readonly kindLabel: string;
	readonly statusLabel: string;
	readonly statusIcon: string;
	readonly statusClassName: string;
	readonly durationLabel: string;
	readonly active: boolean;
	readonly failed: boolean;
}

export interface BackgroundTasksStatusBarLabels {
	/** 触发器的无障碍名称。 */
	readonly trigger: string;
	/** 触发器文案（含数量与状态）。 */
	readonly triggerSummary: string;
	/** 触发器悬浮提示。 */
	readonly triggerTooltip: string;
	/** 弹层头部标题。 */
	readonly panelTitle: string;
	/** 弹层头部统计摘要。 */
	readonly panelSummary: string;
	/** 清除已结束任务按钮文案；无已结束任务时为 null。 */
	readonly clearFinished: string | null;
	/** 运行中任务快捷终止按钮文案。 */
	readonly stop: string;
}

export interface BackgroundTasksStatusBarViewProps {
	readonly items: readonly BackgroundTasksStatusItem[];
	readonly activeCount: number;
	readonly failedCount: number;
	readonly labels: BackgroundTasksStatusBarLabels;
	/** 点击具体任务后关闭弹层，并交由宿主打开右侧活动面板定位该任务。 */
	readonly onSelectTask: (id: string, kind: BackgroundTasksStatusItemKind) => void;
	/** 点击运行中任务的终止快捷按钮。 */
	readonly onStopTask: (id: string, kind: BackgroundTasksStatusItemKind) => void;
	/** 清除已结束任务。 */
	readonly onClearFinished?: () => void;
	/** 弹层开关变化通知（宿主可据此仅在展开时按秒刷新耗时）。 */
	readonly onOpenChange?: (open: boolean) => void;
	readonly className?: string;
	readonly classNames?: {
		readonly trigger?: string;
		readonly content?: string;
	};
}

function resolveDotTone(activeCount: number, failedCount: number): ActivityStatusDotTone {
	if (activeCount > 0) return "primary";
	if (failedCount > 0) return "destructive";
	return "emerald";
}

/**
 * 输入框右上方的后台任务状态条：状态点 + 数量摘要；
 * 点击向上展开简易任务列表（含运行中任务快捷终止按钮），点击具体任务才打开右侧活动面板。
 */
export function BackgroundTasksStatusBarView({
	items,
	activeCount,
	failedCount,
	labels,
	onSelectTask,
	onStopTask,
	onClearFinished,
	onOpenChange,
	className,
	classNames,
}: BackgroundTasksStatusBarViewProps): JSX.Element | null {
	const [open, setOpen] = useState(false);
	if (items.length === 0) return null;

	const hasActive = activeCount > 0;
	const dotTone = resolveDotTone(activeCount, failedCount);

	const handleOpenChange = (next: boolean) => {
		setOpen(next);
		onOpenChange?.(next);
	};

	return (
		<div className={cn("flex justify-end px-1 pt-1.5", className)}>
			<ActivityStatusDotStyles />
			<Popover open={open} onOpenChange={handleOpenChange}>
				<PopoverTrigger asChild>
					<button
						type="button"
						aria-label={labels.trigger}
						title={labels.triggerTooltip}
						className={cn(
							"group flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-[11px] transition-colors",
							open ? "bg-accent/60" : "hover:bg-accent/50",
							classNames?.trigger,
						)}
					>
						<ActivityStatusDot pulse={hasActive} tone={dotTone} />
						<span
							className={cn(
								"whitespace-nowrap font-medium tabular-nums",
								todoLabelSheenClassName(hasActive),
							)}
							style={
								!hasActive && failedCount > 0
									? { color: "var(--destructive)" }
									: todoLabelSheenStyle(hasActive)
							}
						>
							{labels.triggerSummary}
						</span>
					</button>
				</PopoverTrigger>
				<AnimatePresence>
					{open && (
						<PopoverContent
							forceMount
							asChild
							side="top"
							align="end"
							sideOffset={8}
							className={cn(
								FROSTED_SURFACE_CLASS,
								"w-[min(22rem,calc(100vw-2rem))] overflow-visible p-0",
								classNames?.content,
							)}
							style={{ animation: "none" }}
						>
							<motion.div
								initial={{ opacity: 0, scale: 0.97, y: 6 }}
								animate={{ opacity: 1, scale: 1, y: 0 }}
								exit={{ opacity: 0, scale: 0.97, y: 6 }}
								transition={{ duration: 0.12, ease: [0.16, 1, 0.3, 1] }}
								className="relative overflow-visible"
							>
								<ThemeSurface slot="chat.backgroundTasksPanel" />
								<div className="relative z-10 flex max-h-[min(20rem,50vh)] flex-col overflow-hidden rounded-[inherit]">
									<div className="flex shrink-0 items-center gap-2 px-3 pb-2 pt-2.5">
										<ActivityStatusDot pulse={hasActive} tone={dotTone} />
										<span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground">
											{labels.panelTitle}
										</span>
										<span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-muted-foreground">
											{labels.panelSummary}
										</span>
										{labels.clearFinished !== null && onClearFinished ? (
											<Button
												type="button"
												variant="ghost"
												size="xs"
												onClick={onClearFinished}
												className="h-5 shrink-0 rounded-md px-1.5 text-[10px] text-muted-foreground"
											>
												{labels.clearFinished}
											</Button>
										) : null}
									</div>
									<div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-1.5">
										{items.map((item) => {
											const key = `${item.kind}:${item.id}`;
											return (
												<div
													key={key}
													className="group/row flex items-center gap-1 rounded-lg transition-colors hover:bg-accent/50"
												>
													<button
														type="button"
														onClick={() => {
															handleOpenChange(false);
															onSelectTask(item.id, item.kind);
														}}
														className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left"
													>
														<span
															aria-hidden
															className={cn(
																item.statusIcon,
																"h-3.5 w-3.5 shrink-0",
																item.statusClassName,
															)}
														/>
														<div className="min-w-0 flex-1">
															<div
																title={item.title}
																className={cn(
																	"truncate text-[11px] font-medium text-foreground",
																	item.titleIsCode ? "font-mono" : "",
																)}
															>
																{item.title}
															</div>
															<div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
																<span className="shrink-0 rounded bg-muted/70 px-1 py-px text-[10px] uppercase tracking-wide text-muted-foreground">
																	{item.kindLabel}
																</span>
																<span className={cn("truncate", item.statusClassName)}>
																	{item.statusLabel}
																</span>
																<span aria-hidden className="text-border">
																	·
																</span>
																<span className="shrink-0 font-mono tabular-nums text-muted-foreground/70">
																	{item.durationLabel}
																</span>
															</div>
														</div>
														<span
															aria-hidden
															className="icon-[solar--alt-arrow-right-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground/50 opacity-0 transition-opacity group-hover/row:opacity-100"
														/>
													</button>
													{item.active ? (
														<Button
															type="button"
															variant="ghost"
															size="icon-xs"
															aria-label={`${labels.stop} ${item.title}`}
															title={labels.stop}
															onClick={() => onStopTask(item.id, item.kind)}
															className="mr-1 h-6 w-6 shrink-0 rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
														>
															<span
																aria-hidden
																className="icon-[solar--stop-circle-linear] h-3.5 w-3.5"
															/>
														</Button>
													) : null}
												</div>
											);
										})}
									</div>
								</div>
							</motion.div>
						</PopoverContent>
					)}
				</AnimatePresence>
			</Popover>
		</div>
	);
}
