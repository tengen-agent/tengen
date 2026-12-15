import { showToast } from "@shared/store/toast-atoms";
import { type CommonHeaderPresetView, ModelsProviderFormView } from "@tengen-agent/theme-ui/settings";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
	addPresetHeaderRow,
	COMMON_PROVIDER_HEADERS,
	createHeaderRow,
	mergeHeadersFromJson,
	rowsToHeadersRecord,
	serializeHeadersJson,
} from "./provider-headers";
import { EndpointTransportField } from "./EndpointTransportField";
import { EndpointVersionPathField } from "./EndpointVersionPathField";
import { buildModelApiOptions, REMOVED_CODEX_API } from "./model-api-options";
import type { ProviderFormState } from "./useModelsSettingsModel";

export function ModelsProviderForm({
	form,
	setForm,
	onSave,
	onCancel,
	saving,
	saveLabel,
	replacingApiKey = false,
	onCopyApiKey,
}: {
	form: ProviderFormState;
	setForm: React.Dispatch<React.SetStateAction<ProviderFormState>>;
	onSave: () => void;
	onCancel: () => void;
	saving: boolean;
	saveLabel: string;
	replacingApiKey?: boolean;
	onCopyApiKey?: () => void;
}): JSX.Element {
	const { t } = useTranslation("settings");

	const commonHeaders = useMemo<CommonHeaderPresetView[]>(
		() =>
			COMMON_PROVIDER_HEADERS.map((preset) => ({
				key: preset.key,
				defaultValue: preset.defaultValue,
				description: t(preset.descriptionKey),
			})),
		[t],
	);

	const canCopyHeadersJson = Boolean(rowsToHeadersRecord(form.headers));

	const handleAddHeader = (): void => {
		setForm((current) => ({
			...current,
			headers: [...current.headers, createHeaderRow()],
		}));
	};

	const handleUpdateHeader = (id: string, patch: { key?: string; value?: string }): void => {
		setForm((current) => ({
			...current,
			headers: current.headers.map((row) => (row.id === id ? { ...row, ...patch } : row)),
		}));
	};

	const handleRemoveHeader = (id: string): void => {
		setForm((current) => ({
			...current,
			headers: current.headers.filter((row) => row.id !== id),
		}));
	};

	const handleAddCommonHeader = (preset: CommonHeaderPresetView): void => {
		setForm((current) => ({
			...current,
			headers: addPresetHeaderRow(current.headers, preset),
		}));
	};

	const handleImportHeadersJson = (rawJson: string): string | null => {
		const result = mergeHeadersFromJson(form.headers, rawJson);
		if (!result.ok) {
			if (result.reason === "invalid-json") return t("headersJsonInvalid");
			if (result.reason === "not-object") return t("headersJsonMustBeObject");
			return t("headersJsonEmpty");
		}
		setForm((current) => ({
			...current,
			headers: result.rows,
		}));
		return null;
	};

	const handleCopyHeadersJson = (): void => {
		const json = serializeHeadersJson(form.headers);
		void (async () => {
			try {
				await navigator.clipboard.writeText(json);
				showToast({ variant: "success", message: t("headersJsonCopied") });
			} catch {
				showToast({ variant: "error", message: t("headersJsonCopyFailed") });
			}
		})();
	};

	return (
		<ModelsProviderFormView
			form={form}
			onChange={(patch) =>
				setForm((current) => ({
					...current,
					...patch,
					headers: patch.headers ? [...patch.headers] : current.headers,
				}))
			}
			onSave={onSave}
			onCancel={onCancel}
			saving={saving}
			saveLabel={saveLabel}
			apiOptions={buildModelApiOptions(form.api, t)}
			apiError={form.api === REMOVED_CODEX_API ? t("modelSettings.removedCodexHint") : undefined}
			onCopyApiKey={onCopyApiKey}
			commonHeaders={commonHeaders}
			onAddHeader={handleAddHeader}
			onUpdateHeader={handleUpdateHeader}
			onRemoveHeader={handleRemoveHeader}
			onAddCommonHeader={handleAddCommonHeader}
			onImportHeadersJson={handleImportHeadersJson}
			onCopyHeadersJson={handleCopyHeadersJson}
			canCopyHeadersJson={canCopyHeadersJson}
			labels={{
				providerName: t("providerName"),
				apiType: t("apiType"),
				apiKey: t("apiKey"),
				baseUrl: t("baseUrl"),
				apiKeyPlaceholder: t(replacingApiKey ? "replaceApiKeyPlaceholder" : "apiKeyPlaceholder"),
				customHeaders: t("requestHeaders"),
				headerKeyPlaceholder: t("headerKeyPlaceholder"),
				headerValuePlaceholder: t("headerValuePlaceholder"),
				addHeader: t("addHeader"),
				removeHeader: t("removeHeader"),
				addCommonHeader: t("addCommonHeader"),
				importHeadersJson: t("importHeadersJson"),
				copyHeadersJson: t("copyHeadersJson"),
				importHeadersJsonPlaceholder: '{"User-Agent": "Tengen", "X-Title": "Tengen"}',
				applyImportJson: t("applyImportJson"),
				noHeadersHint: t("noHeadersHint"),
				cancel: t("cancel"),
				namePlaceholder: t("modelSettings.endpointNamePlaceholder"),
				baseUrlPlaceholder: t("modelSettings.endpointUrlPlaceholder"),
				copyApiKey: t("copyApiKey"),
			}}
		>
			<EndpointTransportField
				api={form.api}
				value={form}
				onChange={(patch) => setForm((current) => ({ ...current, ...patch }))}
				disabled={saving}
			/>
			<EndpointVersionPathField
				api={form.api}
				baseUrl={form.baseUrl}
				value={form.autoVersionPath}
				onChange={(autoVersionPath) => setForm((current) => ({ ...current, autoVersionPath }))}
				disabled={saving}
			/>
		</ModelsProviderFormView>
	);
}
