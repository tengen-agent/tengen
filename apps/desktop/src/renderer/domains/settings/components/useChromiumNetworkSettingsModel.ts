import { showToast } from "@shared/store/atoms";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChromiumHttp3Settings } from "@/shared/chromium-http3";
import { recordSettingsUsage } from "./recordSettingsUsage";

export interface ChromiumNetworkSettingsModel {
	http3Enabled: boolean;
	disabled: boolean;
	labels: {
		title: string;
		description: string;
		http3Title: string;
		http3Description: string;
		status?: string;
	};
	actions: {
		setHttp3Enabled: (enabled: boolean) => Promise<void>;
	};
}

export function useChromiumNetworkSettingsModel(): ChromiumNetworkSettingsModel {
	const { t } = useTranslation("settings");
	const [settings, setSettings] = useState<ChromiumHttp3Settings>();
	const [pending, setPending] = useState<boolean>();

	useEffect(() => {
		let cancelled = false;
		void window.tengen.settings
			.getChromiumHttp3()
			.then((saved) => {
				if (!cancelled) setSettings(saved);
			})
			.catch(() => {
				if (!cancelled) showToast({ variant: "error", message: t("chromiumNetwork.http3LoadFailed") });
			});
		return () => {
			cancelled = true;
		};
	}, [t]);

	const disabled = !settings || settings.disabledByCommandLine || pending !== undefined;
	const saveHttp3Enabled = useCallback(
		async (enabled: boolean): Promise<void> => {
			if (disabled || enabled === settings?.enabled) return;
			setPending(enabled);
			try {
				const saved = await window.tengen.settings.setChromiumHttp3(enabled);
				setSettings(saved);
				recordSettingsUsage({ tab: "general", action: "changed", target: "http3", value: String(saved.enabled) });
			} catch {
				showToast({ variant: "error", message: t("chromiumNetwork.http3SaveFailed") });
			} finally {
				setPending(undefined);
			}
		},
		[disabled, settings?.enabled, t],
	);

	return {
		// 命令行覆盖只影响本次启动，不能用强制关闭状态改写用户已保存的偏好。
		http3Enabled: settings?.disabledByCommandLine
			? settings.enabledAtLaunch
			: (pending ?? settings?.enabled ?? false),
		disabled,
		labels: {
			title: t("chromiumNetwork.networkTitle"),
			description: t("chromiumNetwork.networkDescription"),
			http3Title: t("chromiumNetwork.http3Label"),
			http3Description: t("chromiumNetwork.http3Description"),
			status: settings?.disabledByCommandLine
				? t("chromiumNetwork.http3DisabledByCommandLine")
				: settings?.restartRequired
					? t("chromiumNetwork.http3RestartRequired")
					: undefined,
		},
		actions: { setHttp3Enabled: saveHttp3Enabled },
	};
}
