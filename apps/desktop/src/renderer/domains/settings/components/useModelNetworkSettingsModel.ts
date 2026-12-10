import { showToast } from "@shared/store/atoms";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { recordSettingsUsage } from "./recordSettingsUsage";

export interface ModelNetworkSettingsModel {
	http3Enabled: boolean;
	restartRequired: boolean;
	loading: boolean;
	saving: boolean;
	labels: {
		title: string;
		description: string;
		http3Title: string;
		http3Description: string;
	};
	actions: {
		setHttp3Enabled: (enabled: boolean) => Promise<void>;
	};
}

export function useModelNetworkSettingsModel(): ModelNetworkSettingsModel {
	const { t } = useTranslation("settings");
	const [http3Enabled, setHttp3Enabled] = useState(false);
	const [restartRequired, setRestartRequired] = useState(false);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		let cancelled = false;
		void window.tengen.settings
			.getModelHttp3()
			.then((settings) => {
				if (cancelled) return;
				setHttp3Enabled(settings.enabled);
				setRestartRequired(settings.restartRequired);
			})
			.catch(() => {
				if (!cancelled) showToast({ variant: "error", message: t("modelSettings.http3LoadFailed") });
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [t]);

	const saveHttp3Enabled = useCallback(
		async (enabled: boolean): Promise<void> => {
			if (enabled === http3Enabled || saving) return;
			const previous = http3Enabled;
			setHttp3Enabled(enabled);
			setSaving(true);
			try {
				const saved = await window.tengen.settings.setModelHttp3(enabled);
				setHttp3Enabled(saved.enabled);
				setRestartRequired(saved.restartRequired);
				recordSettingsUsage({ tab: "models", action: "changed", target: "http3", value: String(saved.enabled) });
			} catch {
				setHttp3Enabled(previous);
				showToast({ variant: "error", message: t("modelSettings.http3SaveFailed") });
			} finally {
				setSaving(false);
			}
		},
		[http3Enabled, saving, t],
	);

	return {
		http3Enabled,
		restartRequired,
		loading,
		saving,
		labels: {
			title: t("modelSettings.networkTitle"),
			description: t("modelSettings.networkDescription"),
			http3Title: t("modelSettings.http3Label"),
			http3Description: restartRequired
				? t("modelSettings.http3RestartRequired")
				: t("modelSettings.http3Description"),
		},
		actions: { setHttp3Enabled: saveHttp3Enabled },
	};
}
