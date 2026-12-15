import {
	PresetProviderModelsListView,
	type PresetProviderModelTestView,
	type PresetProviderModelsListViewLabels,
} from "@tengen-agent/theme-ui/settings";
import { isAnthropicMessagesApi } from "@tengen/ai/protocol";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { thinkingProtocolSelect } from "./model-api-options";
import type {
	PresetProviderRow,
	PresetProvidersSectionLabels,
	PresetProvidersSectionModel,
} from "./usePresetProvidersSectionModel";

export function PresetProviderModelsList({
	row,
	labels,
	saving,
	onThinkingProtocolChange,
	onReorderModels,
	onPinModel,
}: {
	row: PresetProviderRow;
	labels: PresetProvidersSectionLabels;
	saving?: boolean;
	onThinkingProtocolChange?: PresetProvidersSectionModel["onThinkingProtocolChange"];
	onReorderModels?: (fromModelId: string, insertBeforeModelId: string | null) => void;
	onPinModel?: (modelId: string) => void;
}): JSX.Element {
	const { t } = useTranslation("settings");
	const [searchQuery, setSearchQuery] = useState("");
	const [tests, setTests] = useState<Record<string, PresetProviderModelTestView>>({});
	const providerId = row.id;
	// 沿用「测试连通」语义：只判服务可达，不发真实推理请求；探测读 models.json，故需已启用。
	const testModel = useCallback(
		async (modelId: string): Promise<void> => {
			const patch = (test: PresetProviderModelTestView): void => setTests((prev) => ({ ...prev, [modelId]: test }));
			patch({ status: "testing" });
			try {
				const result = await window.tengen.models.probe({ provider: providerId, model: modelId });
				patch({ status: result.ok ? "ok" : "fail", message: result.ok ? result.message : result.error });
			} catch (err) {
				patch({ status: "fail", message: err instanceof Error ? err.message : String(err) });
			}
		},
		[providerId],
	);
	const normalizedQuery = searchQuery.trim().normalize("NFKC").toLocaleLowerCase();
	const allRows = useMemo(() => {
		return row.modelRows.map(({ thinkingProtocol, ...model }) => {
			const item = { ...model, test: tests[model.id] };
			if (!row.enabled || row.managedBy || !onThinkingProtocolChange || !isAnthropicMessagesApi(model.api || row.api)) {
				return item;
			}
			const disabled = !model.hasReasoning || Boolean(saving) || row.refreshing;
			return {
				...item,
				thinkingProtocol: {
					label: t("thinkingProtocol.label"),
					select: {
						"aria-label": t("thinkingProtocol.modelLabel", { model: model.id }),
						...thinkingProtocolSelect(t, thinkingProtocol, disabled, (next) =>
							void onThinkingProtocolChange(providerId, model.id, next),
						),
					},
				},
			};
		});
	}, [row, onThinkingProtocolChange, providerId, saving, t, tests]);
	const modelRows = useMemo(() => {
		if (!normalizedQuery) return allRows;
		return allRows.filter((model) => {
			const searchable = `${model.name}\n${model.id}`.normalize("NFKC").toLocaleLowerCase();
			return searchable.includes(normalizedQuery);
		});
	}, [allRows, normalizedQuery]);
	const viewLabels: PresetProviderModelsListViewLabels = {
		clearSearch: labels.clearModelSearch,
		listLabel: labels.modelListLabel(row.displayName),
		noMatchingModels: labels.noMatchingModels,
		noModels: labels.noModels,
		perMillionTokens: labels.perMillionTokens,
		searchPlaceholder: labels.searchModels(row.displayName),
		thinking: labels.thinking,
		testAction: labels.testConnect,
		testing: labels.testing,
		testOk: labels.testOk,
		testFail: labels.testFailed,
		dragToReorder: labels.dragToReorder,
		pinToTop: labels.pinToTop,
	};
	const canReorder = row.adopted && !row.managedBy;
	return (
		<PresetProviderModelsListView
			labels={viewLabels}
			modelRows={modelRows}
			onSearchQueryChange={setSearchQuery}
			onTest={row.adopted ? (id) => void testModel(id) : undefined}
			onReorder={canReorder ? onReorderModels : undefined}
			onPinToTop={canReorder ? onPinModel : undefined}
			firstModelId={row.modelRows[0]?.id}
			searchQuery={searchQuery}
			totalModelCount={row.modelRows.length}
		/>
	);
}
