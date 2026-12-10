import {
	PresetProviderModelsListView,
	type PresetProviderModelTestView,
	type PresetProviderModelsListViewLabels,
} from "@tengen-agent/theme-ui/settings";
import { useCallback, useMemo, useState } from "react";
import type {
	PresetProviderRow,
	PresetProvidersSectionLabels,
} from "./usePresetProvidersSectionModel";

export function PresetProviderModelsList({
	row,
	labels,
	onReorderModels,
	onPinModel,
}: {
	row: PresetProviderRow;
	labels: PresetProvidersSectionLabels;
	onReorderModels?: (fromModelId: string, insertBeforeModelId: string | null) => void;
	onPinModel?: (modelId: string) => void;
}): JSX.Element {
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
	const allRows = useMemo(
		() => row.modelRows.map((model) => ({ ...model, test: tests[model.id] })),
		[row.modelRows, tests],
	);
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
