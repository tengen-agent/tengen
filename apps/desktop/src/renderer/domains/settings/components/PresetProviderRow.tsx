import { ProviderIcon } from "@tengen-agent/theme-ui/shared";
import { PresetProviderRowView } from "@tengen-agent/theme-ui/settings";
import type { DragEvent } from "react";
import { EndpointTransportField } from "./EndpointTransportField";
import { PresetProviderModelsList } from "./PresetProviderModelsList";
import type {
	PresetProviderRow as PresetProviderRowModel,
	PresetProvidersSectionLabels,
	PresetProvidersSectionModel,
} from "./usePresetProvidersSectionModel";

export function PresetProviderRow({
	row,
	draftKey,
	saving,
	labels,
	onToggleExpanded,
	onToggleEditor,
	onDraftKeyChange,
	onAdopt,
	onTransportChange,
	onThinkingProtocolChange,
	onToggleEnabled,
	onRemove,
	onRefreshModels,
	onCopyApiKey,
	onOpenManagedGuide,
	onReorderModels,
	onPinModel,
	onReorderDragStart,
	onReorderDragEnd,
	onPinToTop,
	variant = "embedded",
}: {
	row: PresetProviderRowModel;
	draftKey: string;
	saving: boolean;
	labels: PresetProvidersSectionLabels;
	onToggleExpanded: (row: PresetProviderRowModel) => void;
	onToggleEditor: (row: PresetProviderRowModel) => void;
	onDraftKeyChange: (rowId: string, key: string) => void;
	onAdopt: (row: PresetProviderRowModel) => Promise<boolean> | Promise<void>;
	onTransportChange?: PresetProvidersSectionModel["onTransportChange"];
	onThinkingProtocolChange?: PresetProvidersSectionModel["onThinkingProtocolChange"];
	onToggleEnabled: (row: PresetProviderRowModel, next: boolean) => Promise<void>;
	onRemove: (row: PresetProviderRowModel) => Promise<void>;
	onRefreshModels: (row: PresetProviderRowModel) => Promise<void>;
	onCopyApiKey: (row: PresetProviderRowModel) => Promise<void>;
	onOpenManagedGuide: () => void;
	onReorderModels?: (row: PresetProviderRowModel, fromModelId: string, insertBeforeModelId: string | null) => Promise<void>;
	onPinModel?: (row: PresetProviderRowModel, modelId: string) => Promise<void>;
	onReorderDragStart?: (event: DragEvent<HTMLSpanElement>) => void;
	onReorderDragEnd?: () => void;
	onPinToTop?: () => void;
	variant?: "embedded" | "card";
}): JSX.Element {
	return (
		<PresetProviderRowView
			row={row}
			draftKey={draftKey}
			saving={saving}
			labels={labels}
			onToggleExpanded={() => onToggleExpanded(row)}
			onToggleEditor={() => onToggleEditor(row)}
			onDraftKeyChange={(key) => onDraftKeyChange(row.id, key)}
			onAdopt={() => void onAdopt(row)}
			onToggleEnabled={(next) => void onToggleEnabled(row, next)}
			onRemove={() => void onRemove(row)}
			onRefreshModels={() => void onRefreshModels(row)}
			onCopyApiKey={() => void onCopyApiKey(row)}
			onOpenManagedGuide={row.managedBy ? onOpenManagedGuide : undefined}
			icon={<ProviderIcon symbol={row.icon} className="h-7 w-7 shrink-0" />}
			modelsList={
				<>
					{row.adopted && !row.managedBy && onTransportChange && (
						<div className="max-w-xs px-4 py-2">
							<EndpointTransportField
								api={row.api}
								value={row}
								onChange={(value) => void onTransportChange(row.id, value)}
								disabled={saving || row.refreshing}
							/>
						</div>
					)}
					<PresetProviderModelsList
						saving={saving}
						onThinkingProtocolChange={onThinkingProtocolChange}
						row={row}
						labels={labels}
						onReorderModels={
							onReorderModels ? (fromId, beforeId) => void onReorderModels(row, fromId, beforeId) : undefined
						}
						onPinModel={onPinModel ? (modelId) => void onPinModel(row, modelId) : undefined}
					/>
				</>
			}
			onReorderDragStart={onReorderDragStart}
			onReorderDragEnd={onReorderDragEnd}
			onPinToTop={onPinToTop}
			variant={variant}
		/>
	);
}
