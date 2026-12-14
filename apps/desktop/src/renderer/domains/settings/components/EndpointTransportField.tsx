import { MotionSelect } from "@tengen-agent/theme-ui/settings";
import { useTranslation } from "react-i18next";
import type { ProviderEntry } from "./useModelsSettingsModel";

type Preference = ProviderEntry["transportPreference"];

/** 默认值只在控件中用空串表示，不写入端点配置。 */
export function EndpointTransportField({
	value,
	onChange,
	disabled,
}: {
	value: Preference;
	onChange: (value: Preference) => void;
	disabled: boolean;
}): JSX.Element {
	const { t } = useTranslation("settings");
	const options = [
		{ value: "", label: t("default"), title: t("modelSettings.transportDescriptions.default") },
		{
			value: "prefer-websocket",
			label: t("modelSettings.transportWebSocket"),
			title: t("modelSettings.transportDescriptions.websocket"),
		},
		{ value: "sse", label: t("modelSettings.transportSse"), title: t("modelSettings.transportDescriptions.sse") },
	] as const;
	return (
		<div className="min-w-0">
			<div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
				{t("modelSettings.transportLabel")}
				<span className="icon-[solar--info-circle-linear] h-3.5 w-3.5" title={options.find((item) => item.value === (value ?? ""))?.title} />
			</div>
			<MotionSelect
				aria-label={t("modelSettings.transportLabel")}
				value={value ?? ""}
				options={options}
				onValueChange={(next) => onChange(options.find((item) => item.value === next)?.value || undefined)}
				triggerClassName="w-full"
				disabled={disabled}
			/>
		</div>
	);
}
