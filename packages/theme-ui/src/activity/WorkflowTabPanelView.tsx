import { Button } from "@tengen-agent/ui/button";
import { type JSX, type ReactNode, useEffect, useRef } from "react";

export interface WorkflowSwitcherItem {
	id: string;
	name: string;
	role?: string;
	durationLabel?: string;
	/** e.g. "1/4"; empty string when the workflow has no todos yet. */
	progressLabel: string;
	statusLabel: string;
	statusIcon: string;
	statusClassName: string;
	objective: string;
	usageLabel: string;
	errorLabel?: string;
	errorDetail?: string;
	selected: boolean;
	/** Queued / pending / running — shows the stop affordance on the selected chip. */
	active: boolean;
}

export interface WorkflowTabPanelViewProps {
	children?: ReactNode;
	items: WorkflowSwitcherItem[];
	emptyLabel: string;
	stopLabel: string;
	/** Shown when the selected workflow has no transcript yet (queued / just started). */
	noTranscriptLabel: string;
	hasTranscript: boolean;
	/** Read-only 1:1 MessageList for the selected workflow (host-supplied). */
	messageList: ReactNode;
	onSelect: (id: string) => void;
	onStop: (id: string) => void;
}

/**
 * 子代理和工作流共用任务选择列表，宿主组合当前任务的操作与反馈。
 */
export function WorkflowTabPanelView({
	children,
	items,
	emptyLabel,
	stopLabel,
	noTranscriptLabel,
	hasTranscript,
	messageList,
	onSelect,
	onStop,
}: WorkflowTabPanelViewProps): JSX.Element {
	const selectedItem = items.find(({ selected }) => selected);
	const selectedRow = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (selectedItem) selectedRow.current?.scrollIntoView?.({ block: "nearest" });
	}, [selectedItem?.id]);
	if (items.length === 0) {
		return (
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-[12px] text-muted-foreground">
				<span className="icon-[solar--users-group-rounded-linear] h-8 w-8 text-muted-foreground/40" />
				<span>{emptyLabel}</span>
			</div>
		);
	}
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex max-h-[min(35%,160px)] shrink-0 flex-col gap-1 overflow-y-auto px-2 py-2">
				{items.map((item) => (
					<div
						key={item.id}
						className={`flex min-w-0 shrink-0 items-center rounded-lg transition-colors duration-200 ${item.selected ? "bg-primary/10 ring-1 ring-inset ring-primary/20" : "hover:bg-muted/50"}`}
					>
						<Button
							ref={item.selected ? selectedRow : undefined}
							type="button"
							variant="ghost"
							size="xs"
							aria-pressed={item.selected}
							onClick={() => onSelect(item.id)}
							className="h-auto min-w-0 flex-1 justify-start gap-2 px-2 py-1.5 text-left hover:bg-transparent"
						>
							<span
								aria-hidden="true"
								className={`${item.statusIcon} h-3.5 w-3.5 shrink-0 ${item.statusClassName}`}
							/>
							<span className="min-w-0 flex-1">
								<span className="block truncate text-[12px] font-medium" title={item.name}>
									{item.name}
								</span>
								<span className="block truncate text-[11px] tabular-nums text-muted-foreground">
									{[item.role, item.statusLabel, item.progressLabel, item.durationLabel]
										.filter(Boolean)
										.join(" · ")}
								</span>
							</span>
						</Button>
						{item.selected && item.active && (
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								title={stopLabel}
								aria-label={stopLabel}
								onClick={() => onStop(item.id)}
								className="mr-0.5 h-5 w-5 rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
							>
								<span className="icon-[solar--stop-circle-linear] h-3 w-3" />
							</Button>
						)}
					</div>
				))}
			</div>
			{selectedItem && (
				<div
					key={selectedItem.id}
					className="shrink-0 bg-background/60 px-3 py-2.5 animate-in fade-in duration-200"
				>
					<div className="flex min-w-0 items-start gap-2">
						<span
							className={`${selectedItem.statusIcon} mt-0.5 h-4 w-4 shrink-0 ${selectedItem.statusClassName}`}
						/>
						<div className="min-w-0 flex-1">
							<div
								className="line-clamp-2 text-[12px] leading-relaxed text-foreground"
								title={selectedItem.objective}
							>
								{selectedItem.objective}
							</div>
							<div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted-foreground">
								<span className={selectedItem.statusClassName}>{selectedItem.statusLabel}</span>
								{selectedItem.progressLabel && <span>{selectedItem.progressLabel}</span>}
								{selectedItem.usageLabel && <span>{selectedItem.usageLabel}</span>}
							</div>
						</div>
					</div>
					{selectedItem.errorLabel && (
						<div className="mt-2 min-w-0 rounded-lg bg-destructive/10 px-2.5 py-2 text-[10px] text-destructive">
							<div className="font-medium">{selectedItem.errorLabel}</div>
							{selectedItem.errorDetail && (
								<div className="mt-0.5 max-h-16 overflow-auto break-words">{selectedItem.errorDetail}</div>
							)}
						</div>
					)}
				</div>
			)}
			<div className="flex shrink-0 flex-wrap items-center gap-1 px-3 empty:hidden">{children}</div>
			{hasTranscript ? (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden">{messageList}</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-[12px] text-muted-foreground">
					<span className="icon-[solar--chat-round-line-linear] h-8 w-8 text-muted-foreground/40" />
					<span className="max-h-full overflow-auto whitespace-pre-wrap break-words p-3">{noTranscriptLabel}</span>
				</div>
			)}
		</div>
	);
}
