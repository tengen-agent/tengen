import { supportsFineGrainedToolStreaming, supportsModelTransportPreference } from "@tengen/ai/protocol";
import { MotionSelect } from "@tengen-agent/theme-ui/settings";
import { Switch } from "@tengen-agent/ui";
import { useTranslation } from "react-i18next";
import type { EndpointPreferences } from "./model-api-options";

/** 仅展示当前协议的传输设置，未配置时采用协议默认值。 */
export function EndpointTransportField({
	api,
	value,
	onChange,
	disabled,
}: {
	api: string;
	value: EndpointPreferences;
	onChange: (patch: EndpointPreferences) => void;
	disabled: boolean;
}): JSX.Element | null {
	const { t } = useTranslation("settings");
	if (supportsFineGrainedToolStreaming(api)) {
		return (
			<label className="flex min-w-0 items-center justify-between gap-3">
				<span className="text-xs font-medium text-foreground">{t("modelSettings.fineGrainedToolStreaming")}</span>
				<Switch
					aria-label={t("modelSettings.fineGrainedToolStreaming")}
					checked={value.fineGrainedToolStreaming ?? true}
					onCheckedChange={(checked) => onChange({ fineGrainedToolStreaming: checked })}
					disabled={disabled}
				/>
			</label>
		);
	}
	if (!supportsModelTransportPreference(api)) return null;
	const preference = value.transportPreference ?? "";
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
				<span className="icon-[solar--info-circle-linear] h-3.5 w-3.5" title={options.find((item) => item.value === preference)?.title} />
			</div>
			<MotionSelect
				aria-label={t("modelSettings.transportLabel")}
				value={preference}
				options={options}
				onValueChange={(next) =>
					onChange({ transportPreference: options.find((item) => item.value === next)?.value || undefined })
				}
				triggerClassName="w-full"
				disabled={disabled}
			/>
		</div>
	);
}
