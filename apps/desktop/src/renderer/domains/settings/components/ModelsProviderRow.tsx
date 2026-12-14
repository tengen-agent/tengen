import { ProviderIcon } from "@tengen-agent/theme-ui/shared";
import { type DragEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Switch, cn } from "@tengen-agent/ui";
import { confirmDialogAtom } from "@shared/store/atoms";
import { useSetAtom } from "jotai";
import { apiLabel, REMOVED_CODEX_API } from "./model-api-options";
import type { ModelsSettingsModel } from "./useModelsSettingsModel";

/** 展开面板每次展示的模型数量；超出部分收进「查看更多」。 */
export const MODEL_PAGE_SIZE = 10;

const CUSTOM_MODEL_DRAG_MIME = "application/x-tengen-custom-model-reorder";

/** baseUrl 去掉协议与末尾斜杠，meta 行里只留主机与路径，降噪。 */
function displayHost(baseUrl: string | undefined): string {
	if (!baseUrl) return "";
	return baseUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

function DropLine({ visible }: { visible: boolean }): JSX.Element {
	return (
		<span
			aria-hidden="true"
			className={cn("mx-2 block h-px rounded-full", visible ? "bg-primary" : "bg-transparent")}
		/>
	);
}

export function ModelsProviderRow({
	name,
	model,
	onReorderDragStart,
	onReorderDragEnd,
	onPinToTop,
}: {
	name: string;
	model: ModelsSettingsModel;
	onReorderDragStart?: (event: DragEvent<HTMLSpanElement>) => void;
	onReorderDragEnd?: () => void;
	onPinToTop?: () => void;
}): JSX.Element | null {
	const { t } = useTranslation("settings");
	const setConfirm = useSetAtom(confirmDialogAtom);
	const provider = model.config?.providers[name];
	if (!provider) return null;

	const isExpanded = model.expandedProvider === name;
	const models = provider.models || [];
	const host = displayHost(provider.baseUrl);
	const providerError = provider.api === REMOVED_CODEX_API || models.some((item) => item.api === REMOVED_CODEX_API)
		? t("modelSettings.removedCodexHint")
		: model.providerErrors?.[name];
	const [visibleCount, setVisibleCount] = useState(MODEL_PAGE_SIZE);
	const [draggingModelIndex, setDraggingModelIndex] = useState<number | null>(null);
	const [dropModelIndex, setDropModelIndex] = useState<number | null>(null);

	// 收起后重置分页与拖拽态：再次展开总是从头看，避免记着上次翻到一半的位置。
	useEffect(() => {
		if (!isExpanded) {
			setVisibleCount(MODEL_PAGE_SIZE);
			setDraggingModelIndex(null);
			setDropModelIndex(null);
		}
	}, [isExpanded]);

	const visibleModels = models.slice(0, visibleCount);
	const remaining = models.length - visibleCount;
	const canReorderModels = models.length >= 2;

	const endModelDrag = (): void => {
		setDraggingModelIndex(null);
		setDropModelIndex(null);
	};

	const resolveInsertBefore = (event: DragEvent<HTMLDivElement>, index: number): number => {
		const rect = event.currentTarget.getBoundingClientRect();
		return event.clientY - rect.top > rect.height / 2 ? index + 1 : index;
	};

	const commitModelDrop = (insertBefore: number): void => {
		const from = draggingModelIndex;
		endModelDrag();
		if (from === null) return;
		const fromModel = visibleModels[from];
		if (!fromModel) return;
		// 落在可见页末尾时：若还有未展开页，插到下一页首条之前；否则插到整个数组末尾。
		const insertBeforeId =
			insertBefore < models.length ? (models[insertBefore]?.id ?? null) : null;
		void model.onReorderModels(name, fromModel.id, insertBeforeId);
	};

	return (
		<div className="overflow-hidden rounded-xl bg-card transition-colors">
			{/* 卡片头：拖拽手柄 + 折叠箭头 + 图标 + 名称与 meta；右侧紧凑操作。 */}
			<div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3">
				<div className="flex min-w-0 items-center gap-2">
					{onReorderDragStart && (
						<span
							aria-hidden="true"
							draggable
							title={t("dragToReorder")}
							onDragStart={onReorderDragStart}
							onDragEnd={onReorderDragEnd}
							className="icon-[solar--hamburger-menu-linear] h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/45 transition-colors hover:text-foreground"
						/>
					)}
					<button
						type="button"
						onClick={() => model.onToggleProvider(name)}
						className="flex min-w-0 flex-1 items-center gap-3 text-left"
						title={name}
					>
						<span
							className={cn(
								"icon-[mdi--chevron-right] h-4 w-4 shrink-0 text-muted-foreground/60 transition-transform duration-150",
								isExpanded && "rotate-90",
							)}
							aria-hidden="true"
						/>
						<span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-secondary/60">
							{provider.icon ? (
								<ProviderIcon symbol={provider.icon} className="h-5 w-5" />
							) : (
								<span className="icon-[mdi--server-outline] h-4 w-4 text-muted-foreground/70" aria-hidden="true" />
							)}
						</span>
						<div className="min-w-0 flex-1">
							<div className="flex items-center gap-2">
								<span className="truncate text-[13px] font-medium text-foreground">{name}</span>
								{providerError && (
									<span className="shrink-0 rounded bg-destructive/10 px-1.5 py-px text-[10px] font-medium text-destructive">
										{t("providerConfigInvalid")}
									</span>
								)}
							</div>
							<div className="mt-0.5 truncate text-[11px] text-muted-foreground/85">
								{provider.api ? (
									apiLabel(provider.api, t)
								) : (
									<span className="text-destructive">{t("missingApiType")}</span>
								)}{" "}
								· {models.length} {t("models")}
								{host && <span className="font-mono text-[10.5px]"> · {host}</span>}							</div>
						</div>
					</button>
				</div>
				<div className="flex items-center gap-0.5">
					{onPinToTop && (
						<Button
							variant="ghost"
							size="icon-sm"
							onClick={(e) => {
								e.stopPropagation();
								onPinToTop();
							}}
							disabled={model.saving}
							title={t("pinToTop")}
							aria-label={t("pinToTop")}
							className="text-muted-foreground/80 hover:text-foreground"
						>
							<span className="icon-[solar--pin-linear] h-3.5 w-3.5" />
						</Button>
					)}
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={(e) => {
							e.stopPropagation();
							model.onStartAddModel(name);
						}}
						title={t("addModel")}
						aria-label={t("addModel")}
						className="text-muted-foreground/80 hover:text-foreground"
					>
						<span className="icon-[mdi--plus] h-4 w-4" />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={(e) => {
							e.stopPropagation();
							model.onStartEditProvider(name);
						}}
						title={t("editProvider")}
						aria-label={t("editProvider")}
						className="text-muted-foreground/80 hover:text-foreground"
					>
						<span className="icon-[mdi--pencil-outline] h-3.5 w-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={(e) => {
							e.stopPropagation();
							void model.onDeleteProvider(name);
						}}
						title={t("delete")}
						aria-label={t("delete")}
						className="text-muted-foreground/80 hover:text-destructive"
					>
						<span className="icon-[mdi--delete-outline] h-3.5 w-3.5" />
					</Button>
					<Switch
						size="sm"
						checked={!provider.disabled}
						disabled={model.saving}
						onCheckedChange={(next) => void model.onToggleProviderEnabled(name, next)}
						aria-label={t("toggleProvider", { provider: name })}
						className="ml-1"
					/>
				</div>
			</div>

			{providerError && (
				<div
					role="alert"
					className="mx-4 mb-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive"
				>
					<span className="icon-[solar--danger-triangle-linear] mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
					<span className="min-w-0 break-words font-mono">{providerError}</span>
				</div>
			)}

			{isExpanded && (
				<div className="px-4 pb-3.5">
					<div className="rounded-lg border border-border/40 bg-secondary/40 p-1">
						{models.length === 0 && (
							<div className="px-3 py-5 text-center text-[11.5px] text-muted-foreground/80">
								{t("noCustomModels")}
							</div>
						)}

						{visibleModels.length > 0 && (
							<div
								onDragOver={(event) => {
									if (draggingModelIndex === null) return;
									event.preventDefault();
									event.stopPropagation();
									event.dataTransfer.dropEffect = "move";
									setDropModelIndex(visibleModels.length);
								}}
								onDrop={(event) => {
									if (draggingModelIndex === null) return;
									event.preventDefault();
									event.stopPropagation();
									commitModelDrop(visibleModels.length);
								}}
							>
								{visibleModels.map((item, index) => {
									const displayName = item.name || item.id;

									return (
										<div key={item.id}>
											{canReorderModels && <DropLine visible={dropModelIndex === index} />}
											<div
												onDragOver={(event) => {
													if (draggingModelIndex === null) return;
													event.preventDefault();
													event.stopPropagation();
													event.dataTransfer.dropEffect = "move";
													const insertBefore = resolveInsertBefore(event, index);
													setDropModelIndex((prev) => (prev === insertBefore ? prev : insertBefore));
												}}
												onDrop={(event) => {
													if (draggingModelIndex === null) return;
													event.preventDefault();
													event.stopPropagation();
													commitModelDrop(resolveInsertBefore(event, index));
												}}
												className={cn(
													"group flex items-center gap-2.5 rounded-md px-2.5 py-1.5 transition-colors hover:bg-accent/40",
													draggingModelIndex === index && "opacity-40",
												)}
											>
												{canReorderModels && (
													<span
														aria-hidden="true"
														draggable
														title={t("dragToReorder")}
														onDragStart={(event) => {
															event.stopPropagation();
															event.dataTransfer.effectAllowed = "move";
															event.dataTransfer.setData(CUSTOM_MODEL_DRAG_MIME, item.id);
															setDraggingModelIndex(index);
														}}
														onDragEnd={(event) => {
															event.stopPropagation();
															endModelDrag();
														}}
														className="icon-[solar--hamburger-menu-linear] h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/40 transition-colors hover:text-foreground"
													/>
												)}
												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
														<span className="truncate text-[12px] font-medium text-foreground" title={displayName}>
															{displayName}
														</span>
														{item.api === REMOVED_CODEX_API && (
															<span className="text-[11px] text-destructive">{t("modelSettings.removedApi")}</span>
														)}
														{item.input?.includes("image") && (
															<span className="shrink-0 rounded bg-primary/10 px-1 py-px text-[9px] text-primary">
																{t("vision")}
															</span>
														)}
														{item.reasoning && (
															<span className="shrink-0 rounded bg-accent px-1 py-px text-[9px] text-muted-foreground">
																{t("thinking")}
															</span>
														)}
														{item.imageGeneration?.textToImage && (
															<span className="shrink-0 rounded bg-primary/10 px-1 py-px text-[9px] text-primary">
																{t("supportsTextToImage")}
															</span>
														)}
														{item.imageGeneration?.imageToImage && (
															<span className="shrink-0 rounded bg-primary/10 px-1 py-px text-[9px] text-primary">
																{t("supportsImageToImage")}
															</span>
														)}
													</div>
													<div className="mt-px flex items-center gap-2 truncate text-[10.5px] text-muted-foreground/70">
														<span className="truncate font-mono" title={item.id}>
															{item.id}
														</span>
														{item.contextWindow != null && (
															<span className="shrink-0">{(item.contextWindow / 1024).toFixed(0)}K ctx</span>
														)}
														{item.maxTokens != null && (
															<span className="shrink-0">{(item.maxTokens / 1024).toFixed(0)}K max</span>
														)}
													</div>
												</div>
												<div className="flex shrink-0 items-center gap-0.5">
													{canReorderModels && index > 0 && (
														<Button
															variant="ghost"
															size="icon-xs"
															onClick={() => void model.onPinModel(name, item.id)}
															disabled={model.saving}
															className="text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
															title={t("pinToTop")}
															aria-label={t("pinToTop")}
														>
															<span className="icon-[solar--pin-linear] h-3 w-3" />
														</Button>
													)}
													<Button
														variant="ghost"
														size="icon-xs"
														onClick={() => model.onStartEditModel(name, item.id)}
														className="text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
														title={t("editModel")}
														aria-label={t("editModel")}
													>
														<span className="icon-[mdi--pencil-outline] h-3 w-3" />
													</Button>
													<Button
														variant="ghost"
														size="icon-xs"
														onClick={() => void model.onDeleteModel(name, item.id)}
														className="text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
														title={t("deleteModel")}
														aria-label={t("deleteModel")}
													>
														<span className="icon-[mdi--close] h-3 w-3" />
													</Button>
												</div>
											</div>
										</div>
									);
								})}
								{canReorderModels && <DropLine visible={dropModelIndex === visibleModels.length} />}
							</div>
						)}

						{remaining > 0 && (
							<button
								type="button"
								onClick={() => setVisibleCount((count) => count + MODEL_PAGE_SIZE)}
								className="mt-0.5 flex w-full items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground"
							>
								<span className="icon-[mdi--chevron-down] h-3.5 w-3.5" aria-hidden="true" />
								{t("showMoreModels", { n: remaining })}
							</button>
						)}

						<div className="flex items-center gap-1 px-1.5 pb-0.5 pt-1">
							<Button
								variant="ghost"
								size="sm"
								onClick={() => model.onStartAddModel(name)}
								className="h-7 gap-1.5 px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
							>
								<span className="icon-[mdi--plus] h-3.5 w-3.5" />
								{t("addModel")}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => model.onStartFetchProviderModels(name)}
								disabled={!provider.baseUrl || model.fetchingModelsFor === name}
								title={provider.baseUrl ? undefined : t("fetchModelsNeedsBaseUrl")}
								className="h-7 gap-1.5 px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
							>
								<span
									className={cn(
										"h-3.5 w-3.5",
										model.fetchingModelsFor === name
											? "icon-[mdi--loading] animate-spin"
											: "icon-[mdi--cloud-download-outline]",
									)}
								/>
								{t("fetchModels")}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => {
									// 二次确认在这里组装：弹层是全局根组件，确认后才真正清空。
									setConfirm({
										title: t("clearModels"),
										message: t("clearModelsConfirmMessage", { name, n: models.length }),
										variant: "danger",
										onConfirm: () => model.onClearProviderModels(name),
									});
								}}
								title={t("clearModels")}
								className="h-7 gap-1.5 px-2 text-[11.5px] text-muted-foreground hover:text-destructive"
							>
								<span className="icon-[mdi--delete-sweep-outline] h-3.5 w-3.5" />
								{t("clearModels")}
							</Button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
