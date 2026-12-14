import {
	AddAiServiceDialogView,
	type AddAiServicePresetOption,
	type AddAiServiceSelectedPreset,
} from "@tengen-agent/theme-ui/settings";
import { type ModelTransportPreference, supportsModelTransportPreference } from "@tengen/ai/protocol";
import { EndpointTransportField } from "./EndpointTransportField";
import { apiLabel } from "./model-api-options";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PresetProviderRow, PresetProvidersSectionModel } from "./usePresetProvidersSectionModel";

function displayHost(baseUrl: string | undefined): string {
	if (!baseUrl) return "";
	return baseUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

function matchesSearch(query: string, fields: readonly (string | undefined)[]): boolean {
	if (!query) return true;
	return fields.some((field) => field?.toLowerCase().includes(query));
}

export function AddAiServiceDialog({
	open,
	onOpenChange,
	presetModel,
	onSelectCustomEndpoint,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	presetModel: PresetProvidersSectionModel;
	onSelectCustomEndpoint: () => void;
}): JSX.Element {
	const { t } = useTranslation("settings");
	const [search, setSearch] = useState("");
	const [transportPreference, setTransportPreference] = useState<ModelTransportPreference>();
	const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);

	useEffect(() => {
		if (!open) {
			setSearch("");
			setSelectedPresetId(null);
		}
	}, [open]);

	const normalizedQuery = search.trim().toLowerCase();

	const availablePresets = useMemo(
		() => presetModel.rows.filter((row) => !row.offline),
		[presetModel.rows],
	);

	const selectedRow: PresetProviderRow | null = useMemo(
		() => (selectedPresetId ? (availablePresets.find((row) => row.id === selectedPresetId) ?? null) : null),
		[availablePresets, selectedPresetId],
	);

	const customTitle = t("customEndpoint");
	const customSubtitle = t("customEndpointDescription");

	const customOption = useMemo(() => {
		const matched = matchesSearch(normalizedQuery, [
			customTitle,
			customSubtitle,
			"custom",
			"endpoint",
			"local",
			"openai",
			"anthropic",
			"ollama",
			"自定义",
			"本地",
		]);
		return matched ? { title: customTitle, subtitle: customSubtitle } : null;
	}, [customSubtitle, customTitle, normalizedQuery]);

	const { apiKeyPresets, externalPresets } = useMemo(() => {
		const apiKey: AddAiServicePresetOption[] = [];
		const external: AddAiServicePresetOption[] = [];

		for (const row of availablePresets) {
			const protocol = apiLabel(row.api, t);
			if (!matchesSearch(normalizedQuery, [row.displayName, row.id, row.baseUrl, row.api, protocol])) {
				continue;
			}
			if (row.managedBy) {
				external.push({
					id: row.id,
					displayName: row.displayName,
					icon: row.icon,
					subtitle: row.adopted ? presetModel.labels.managedConnected : presetModel.labels.managedNotConnected,
					statusLabel: row.adopted ? t("serviceConnected") : undefined,
				});
			} else {
				apiKey.push({
					id: row.id,
					displayName: row.displayName,
					icon: row.icon,
					subtitle: displayHost(row.baseUrl) || protocol,
					statusLabel: row.adopted ? t("serviceAdded") : undefined,
				});
			}
		}

		return { apiKeyPresets: apiKey, externalPresets: external };
	}, [availablePresets, normalizedQuery, presetModel.labels.managedConnected, presetModel.labels.managedNotConnected, t]);

	const selectedPreset: AddAiServiceSelectedPreset | null = useMemo(() => {
		if (!selectedRow) return null;
		const host = displayHost(selectedRow.baseUrl);
		const modelSummary = presetModel.labels.modelsCount(selectedRow.models.length);
		return {
			id: selectedRow.id,
			displayName: selectedRow.displayName,
			icon: selectedRow.icon,
			subtitle: host ? `${host} · ${modelSummary}` : modelSummary,
			adopted: selectedRow.adopted,
			hasApiKey: selectedRow.hasApiKey,
			error: selectedRow.modelsError,
		};
	}, [presetModel.labels, selectedRow]);

	const handleSelectCustom = (): void => {
		onOpenChange(false);
		onSelectCustomEndpoint();
	};

	const handleSelectPreset = (id: string): void => {
		const row = availablePresets.find((item) => item.id === id);
		if (!row) return;
		if (row.managedBy) {
			onOpenChange(false);
			presetModel.onOpenManagedGuide();
			return;
		}
		setTransportPreference(row.transportPreference);
		setSelectedPresetId(row.id);
	};

	const handleSubmitPresetKey = (): void => {
		if (!selectedRow) return;
		void (async () => {
			const adopted = await presetModel.onAdopt({ ...selectedRow, transportPreference });
			if (adopted) {
				onOpenChange(false);
			}
		})();
	};

	return (
		<AddAiServiceDialogView
			open={open}
			onOpenChange={onOpenChange}
			search={search}
			onSearchChange={setSearch}
			catalogError={presetModel.error}
			refreshingCatalog={presetModel.refreshingCatalog}
			onRefreshCatalog={() => void presetModel.onRefreshCatalog()}
			customOption={customOption}
			apiKeyPresets={apiKeyPresets}
			externalPresets={externalPresets}
			selectedPreset={selectedPreset}
			draftKey={selectedRow ? (presetModel.draftKeys[selectedRow.id] ?? "") : ""}
			saving={presetModel.saving}
			onSelectCustom={handleSelectCustom}
			onSelectPreset={handleSelectPreset}
			onBackToList={() => setSelectedPresetId(null)}
			onDraftKeyChange={(value) => {
				if (selectedRow) presetModel.onDraftKeyChange(selectedRow.id, value);
			}}
			onSubmitPresetKey={handleSubmitPresetKey}
			onCopyApiKey={
				selectedRow?.hasApiKey ? () => void presetModel.onCopyApiKey(selectedRow) : undefined
			}
			labels={{
				title: t("addAiService"),
				description: t("addAiServiceDescription"),
				searchPlaceholder: t("filterServicesPlaceholder"),
				clearSearch: t("clearServiceSearch"),
				noMatchingServices: t("noMatchingServices"),
				refreshCatalog: presetModel.labels.refreshCatalog,
				apiKeySectionTitle: t("connectWithApiKey"),
				externalSectionTitle: t("connectExternal"),
				back: t("backToServiceList"),
				cancel: presetModel.labels.cancel,
				enable: presetModel.labels.enable,
				save: presetModel.labels.save,
				apiKeyLabel: presetModel.labels.apiKeyLabel,
				apiKeyDirect: presetModel.labels.apiKeyDirect,
				apiKeyPlaceholder: presetModel.labels.apiKeyPlaceholder,
				encryptedApiKeyPlaceholder: presetModel.labels.encryptedApiKeyPlaceholder,
				copyApiKey: presetModel.labels.copyApiKey,
			}}
		>
			{selectedRow && !selectedRow.managedBy && supportsModelTransportPreference(selectedRow.api) && (
				<EndpointTransportField value={transportPreference} onChange={setTransportPreference} disabled={presetModel.saving} />
			)}
		</AddAiServiceDialogView>
	);
}
