import { Button, Input, cn } from "@tengen-agent/ui";
import { type DragEvent, type JSX, useState } from "react";
import { MotionSelect, type MotionSelectProps } from "./MotionSelect";

const PRESET_MODEL_DRAG_MIME = "application/x-tengen-preset-model-reorder";

/** 单个模型的连通性测试结果。 */
export interface PresetProviderModelTestView {
	readonly status: "testing" | "ok" | "fail";
	readonly message?: string;
}

export interface PresetProviderModelRowView {
	readonly contextWindow?: number | null;
	readonly hasReasoning?: boolean;
	/** 上游声明的思考档位，跟在「思考」标记后面。 */
	readonly reasoningLevels?: readonly string[];
	readonly hasVision?: boolean;
	readonly id: string;
	readonly name: string;
	readonly price?: string | null;
	readonly test?: PresetProviderModelTestView;
	readonly thinkingProtocol?: {
		readonly label: string;
		readonly select: Pick<MotionSelectProps, "value" | "options" | "disabled" | "onValueChange" | "aria-label">;
	};
}

export interface PresetProviderModelsListViewLabels {
	readonly clearSearch: string;
	readonly listLabel: string;
	readonly noMatchingModels: string;
	readonly noModels: string;
	readonly perMillionTokens: string;
	readonly searchPlaceholder: string;
	readonly thinking: string;
	readonly testAction: string;
	readonly testing: string;
	readonly testOk: string;
	readonly testFail: string;
	readonly dragToReorder?: string;
	readonly pinToTop?: string;
}

export interface PresetProviderModelsListViewProps {
	readonly labels: PresetProviderModelsListViewLabels;
	readonly modelRows: readonly PresetProviderModelRowView[];
	readonly onSearchQueryChange: (value: string) => void;
	/** 缺省则不显示测试按钮(服务商还没启用,无从探测)。 */
	readonly onTest?: (modelId: string) => void;
	/** 缺省或处于搜索过滤中时不启用拖拽排序。 */
	readonly onReorder?: (fromId: string, insertBeforeId: string | null) => void;
	readonly onPinToTop?: (modelId: string) => void;
	/** 完整模型列表的首个 id，用于避免给已在顶部的模型显示「置顶」。 */
	readonly firstModelId?: string;
	readonly searchQuery: string;
	readonly totalModelCount: number;
}

function DropLine({ visible }: { readonly visible: boolean }): JSX.Element {
	return (
		<span
			aria-hidden="true"
			className={cn("mx-3 block h-px rounded-full", visible ? "bg-primary" : "bg-transparent")}
		/>
	);
}

export function PresetProviderModelsListView({
	labels,
	modelRows,
	onSearchQueryChange,
	onTest,
	onReorder,
	onPinToTop,
	firstModelId,
	searchQuery,
	totalModelCount,
}: PresetProviderModelsListViewProps): JSX.Element {
	const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
	const [dropIndex, setDropIndex] = useState<number | null>(null);

	const canDrag = Boolean(onReorder) && !searchQuery.trim() && modelRows.length >= 2;
	const topId = firstModelId ?? modelRows[0]?.id;

	const endDrag = (): void => {
		setDraggingIndex(null);
		setDropIndex(null);
	};

	const resolveInsertBefore = (event: DragEvent<HTMLDivElement>, index: number): number => {
		const rect = event.currentTarget.getBoundingClientRect();
		return event.clientY - rect.top > rect.height / 2 ? index + 1 : index;
	};

	const commitDrop = (insertBefore: number): void => {
		const from = draggingIndex;
		endDrag();
		if (from === null || !onReorder) return;
		const fromRow = modelRows[from];
		if (!fromRow) return;
		const insertBeforeId = insertBefore < modelRows.length ? (modelRows[insertBefore]?.id ?? null) : null;
		onReorder(fromRow.id, insertBeforeId);
	};

	return (
		<div className="border-t border-border bg-secondary/30">
			{totalModelCount > 0 && (
				<div className="px-5 py-2">
					<div className="relative">
						<span
							aria-hidden="true"
							className="icon-[solar--magnifer-linear] pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/60"
						/>
						<Input
							type="search"
							value={searchQuery}
							onChange={(event) => onSearchQueryChange(event.target.value)}
							placeholder={labels.searchPlaceholder}
							aria-label={labels.searchPlaceholder}
							className="h-7 bg-background/40 pl-8 pr-8 text-[11px]"
						/>
						{searchQuery && (
							<button
								type="button"
								onClick={() => onSearchQueryChange("")}
								aria-label={labels.clearSearch}
								className="absolute right-1.5 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<span aria-hidden="true" className="icon-[solar--close-circle-linear] size-3.5" />
							</button>
						)}
					</div>
				</div>
			)}
			<div
				role="region"
				aria-label={labels.listLabel}
				tabIndex={0}
				onDragOver={(event) => {
					if (draggingIndex === null) return;
					event.preventDefault();
					event.stopPropagation();
					event.dataTransfer.dropEffect = "move";
					setDropIndex(modelRows.length);
				}}
				onDrop={(event) => {
					if (draggingIndex === null) return;
					event.preventDefault();
					event.stopPropagation();
					commitDrop(modelRows.length);
				}}
				className="max-h-[min(24rem,50vh)] overflow-y-auto overscroll-contain outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
			>
				{modelRows.length === 0 && (
					<div aria-live="polite" className="px-5 py-4 text-center text-[12px] text-muted-foreground">
						{totalModelCount > 0 ? labels.noMatchingModels : labels.noModels}
					</div>
				)}
				{modelRows.map((model, index) => (
					<div key={model.id} className="border-b border-border/50 last:border-b-0">
						{canDrag && <DropLine visible={dropIndex === index} />}
						<div
							onDragOver={(event) => {
								if (draggingIndex === null) return;
								event.preventDefault();
								event.stopPropagation();
								event.dataTransfer.dropEffect = "move";
								const insertBefore = resolveInsertBefore(event, index);
								setDropIndex((prev) => (prev === insertBefore ? prev : insertBefore));
							}}
							onDrop={(event) => {
								if (draggingIndex === null) return;
								event.preventDefault();
								event.stopPropagation();
								commitDrop(resolveInsertBefore(event, index));
							}}
							className={cn(
								"group flex items-center gap-3 px-5 py-2 transition-colors hover:bg-accent/40",
								draggingIndex === index && "opacity-40",
							)}
						>
							{canDrag && (
								<span
									aria-hidden="true"
									draggable
									title={labels.dragToReorder}
									onDragStart={(event) => {
										event.stopPropagation();
										event.dataTransfer.effectAllowed = "move";
										event.dataTransfer.setData(PRESET_MODEL_DRAG_MIME, model.id);
										setDraggingIndex(index);
									}}
									onDragEnd={(event) => {
										event.stopPropagation();
										endDrag();
									}}
									className="icon-[solar--hamburger-menu-linear] h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/45 transition-colors hover:text-foreground"
								/>
							)}
							<div className="min-w-0 flex-1">
								<div className="truncate text-[12px] text-foreground">{model.name}</div>
								{model.name !== model.id && (
									<div className="truncate text-[10px] text-muted-foreground/70">{model.id}</div>
								)}
								{model.price && (
									<div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground/80">
										<span>{model.price}</span>
										<span className="rounded bg-accent px-1 py-0.5 text-[9px] text-muted-foreground">
											{labels.perMillionTokens}
										</span>
									</div>
								)}
							</div>
							<span className="flex shrink-0 items-center gap-2 text-[10px] text-muted-foreground">
								{model.contextWindow != null && <span>{(model.contextWindow / 1024).toFixed(0)}K ctx</span>}
								{model.hasVision && (
									<span className="rounded bg-primary/10 px-1 py-0.5 text-[9px] text-primary">vision</span>
								)}
								{model.hasReasoning && (
									<span className="rounded bg-accent px-1 py-0.5 text-[9px] text-muted-foreground">
										{labels.thinking}
										{model.reasoningLevels?.length ? ` · ${model.reasoningLevels.join("/")}` : ""}
									</span>
								)}
							</span>
							{onPinToTop && model.id !== topId && (
								<Button
									variant="ghost"
									size="icon-xs"
									onClick={() => onPinToTop(model.id)}
									title={labels.pinToTop}
									aria-label={labels.pinToTop}
									className="shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
								>
									<span className="icon-[solar--pin-linear] h-3 w-3" />
								</Button>
							)}
							{onTest && <ModelTestControl model={model} labels={labels} onTest={onTest} />}
						</div>
						{model.thinkingProtocol && (
							<div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 pb-2 text-[11px] text-muted-foreground">
								<span>{model.thinkingProtocol.label}</span>
								<MotionSelect {...model.thinkingProtocol.select} triggerClassName="h-7 min-w-28" />
							</div>
						)}
					</div>
				))}
				{canDrag && <DropLine visible={dropIndex === modelRows.length} />}
			</div>
		</div>
	);
}

function ModelTestControl({
	model,
	labels,
	onTest,
}: {
	readonly model: PresetProviderModelRowView;
	readonly labels: PresetProviderModelsListViewLabels;
	readonly onTest: (modelId: string) => void;
}): JSX.Element {
	const test = model.test;
	if (test?.status === "testing") {
		return (
			<Button variant="ghost" size="xs" disabled className="shrink-0">
				<span className="icon-[solar--refresh-linear] h-3 w-3 animate-spin" />
				{labels.testing}
			</Button>
		);
	}
	if (test?.status === "ok" || test?.status === "fail") {
		const ok = test.status === "ok";
		return (
			<Button
				variant="ghost"
				size="xs"
				onClick={() => onTest(model.id)}
				title={test.message}
				className={cn("shrink-0", ok ? "text-emerald-400" : "text-destructive")}
			>
				<span
					className={cn("h-3 w-3", ok ? "icon-[solar--check-circle-linear]" : "icon-[solar--danger-triangle-linear]")}
				/>
				{ok ? labels.testOk : labels.testFail}
			</Button>
		);
	}
	return (
		<Button variant="ghost" size="xs" onClick={() => onTest(model.id)} title={labels.testAction} className="shrink-0">
			<span className="icon-[solar--plug-circle-linear] h-3 w-3" />
			{labels.testAction}
		</Button>
	);
}
