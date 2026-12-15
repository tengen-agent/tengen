import { supportsFineGrainedToolStreaming, supportsModelTransportPreference } from "@tengen/ai/protocol";
import { ModelsProvidersSectionView } from "@tengen-agent/theme-ui/settings";
import { cn } from "@tengen-agent/ui";
import { type DragEvent, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SETTINGS_SECTION } from "../registry";
import { AddAiServiceDialog } from "./AddAiServiceDialog";
import { ModelsFetchedModelsDrawer } from "./ModelsFetchedModelsDrawer";
import { ModelsModelDialog } from "./ModelsModelDialog";
import { ModelsProviderDialog } from "./ModelsProviderDialog";
import { ModelsProviderRow } from "./ModelsProviderRow";
import { PresetProviderRow } from "./PresetProviderRow";
import type { ModelsSettingsModel } from "./useModelsSettingsModel";
import type { PresetProviderRow as PresetProviderRowModel, PresetProvidersSectionModel } from "./usePresetProvidersSectionModel";

const PROVIDER_DRAG_MIME = "application/x-tengen-provider-reorder";

type ConfiguredEntry =
	| { kind: "preset"; id: string; row: PresetProviderRowModel }
	| { kind: "custom"; id: string };

function ProviderDropLine({ visible }: { visible: boolean }): JSX.Element {
	return (
		<span
			aria-hidden="true"
			className={cn("mx-2 block h-px rounded-full", visible ? "bg-primary" : "bg-transparent")}
		/>
	);
}

export function ModelsProvidersSection({
	model,
	presetModel,
}: {
	model: ModelsSettingsModel;
	presetModel?: PresetProvidersSectionModel;
}): JSX.Element {
	const { t } = useTranslation("settings");
	const [addServiceOpen, setAddServiceOpen] = useState(false);
	const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
	const [dropIndex, setDropIndex] = useState<number | null>(null);

	const adoptedPresetById = useMemo(
		() => new Map((presetModel?.rows ?? []).filter((row) => row.adopted).map((row) => [row.id, row])),
		[presetModel?.rows],
	);

	const configuredEntries = useMemo<ConfiguredEntry[]>(() => {
		const providers = model.config?.providers;
		if (!providers) return [];
		const entries: ConfiguredEntry[] = [];

		for (const name of Object.keys(providers)) {
			const provider = providers[name];
			if (!provider) continue;
			const isManagedOrTemplate = provider.source === "template" || provider.source === "magpie";
			if (isManagedOrTemplate) {
				const presetRow = adoptedPresetById.get(name);
				if (presetRow && presetModel) {
					entries.push({ kind: "preset", id: name, row: presetRow });
				}
				continue;
			}
			entries.push({ kind: "custom", id: name });
		}

		return entries;
	}, [adoptedPresetById, model.config?.providers, presetModel]);

	const canReorder = configuredEntries.length >= 2;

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
		if (from === null) return;
		const fromEntry = configuredEntries[from];
		if (!fromEntry) return;
		const insertBeforeId =
			insertBefore < configuredEntries.length ? (configuredEntries[insertBefore]?.id ?? null) : null;
		void model.onReorderProviders(fromEntry.id, insertBeforeId);
	};

	const configuredRows = (
		<div
			className="flex flex-col gap-1.5"
			onDragOver={(event) => {
				if (draggingIndex === null) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "move";
				setDropIndex(configuredEntries.length);
			}}
			onDrop={(event) => {
				if (draggingIndex === null) return;
				event.preventDefault();
				commitDrop(configuredEntries.length);
			}}
		>
			{configuredEntries.map((entry, index) => {
				const onReorderDragStart = canReorder
					? (event: DragEvent<HTMLSpanElement>) => {
							event.dataTransfer.effectAllowed = "move";
							event.dataTransfer.setData(PROVIDER_DRAG_MIME, entry.id);
							setDraggingIndex(index);
						}
					: undefined;
				const onPinToTop = canReorder && index > 0 ? () => void model.onPinProvider(entry.id) : undefined;

				return (
					<div key={entry.id}>
						{canReorder && <ProviderDropLine visible={dropIndex === index} />}
						<div
							className={cn(draggingIndex === index && "opacity-40")}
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
						>
							{entry.kind === "preset" && presetModel ? (
								<PresetProviderRow
									row={entry.row}
									draftKey={presetModel.draftKeys[entry.row.id] ?? ""}
									saving={presetModel.saving}
									labels={presetModel.labels}
									onToggleExpanded={presetModel.onToggleExpanded}
									onToggleEditor={presetModel.onToggleEditor}
									onDraftKeyChange={presetModel.onDraftKeyChange}
									onAdopt={presetModel.onAdopt}
									onThinkingProtocolChange={presetModel.onThinkingProtocolChange}
									onTransportChange={supportsModelTransportPreference(model.config?.providers[entry.id]?.api) ||
										supportsFineGrainedToolStreaming(model.config?.providers[entry.id]?.api)
										? presetModel.onTransportChange
										: undefined}
									onToggleEnabled={presetModel.onToggleEnabled}
									onRemove={presetModel.onRemove}
									onRefreshModels={presetModel.onRefreshModels}
									onReorderModels={presetModel.onReorderModels}
									onPinModel={presetModel.onPinModel}
									onCopyApiKey={presetModel.onCopyApiKey}
									onOpenManagedGuide={presetModel.onOpenManagedGuide}
									onReorderDragStart={onReorderDragStart}
									onReorderDragEnd={endDrag}
									onPinToTop={onPinToTop}
									variant="card"
								/>
							) : (
								<ModelsProviderRow
									name={entry.id}
									model={model}
									onReorderDragStart={onReorderDragStart}
									onReorderDragEnd={endDrag}
									onPinToTop={onPinToTop}
								/>
							)}
						</div>
					</div>
				);
			})}
			{canReorder && <ProviderDropLine visible={dropIndex === configuredEntries.length} />}
		</div>
	);

	const handleStartAdd = (): void => {
		if (presetModel) {
			setAddServiceOpen(true);
		} else {
			model.onStartAddProvider();
		}
	};

	return (
		<>
			<ModelsProvidersSectionView
				section={SETTINGS_SECTION["models-providers"]}
				labels={{
					localProviders: t("aiServices"),
					addProvider: t("addAiService"),
					noProvidersAdded: t("noAiServicesConfigured"),
				}}
				count={configuredEntries.length}
				showAddButton={!model.addingProvider}
				onStartAdd={handleStartAdd}
				empty={configuredEntries.length === 0}
				rows={configuredEntries.length > 0 ? configuredRows : null}
			/>
			{presetModel && (
				<AddAiServiceDialog
					open={addServiceOpen}
					onOpenChange={setAddServiceOpen}
					presetModel={presetModel}
					onSelectCustomEndpoint={model.onStartAddProvider}
				/>
			)}
			<ModelsProviderDialog model={model} />
			<ModelsModelDialog model={model} />
			<ModelsFetchedModelsDrawer model={model} />
		</>
	);
}
