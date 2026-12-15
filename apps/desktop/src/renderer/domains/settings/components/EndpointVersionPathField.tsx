import { defaultEndpointVersionSegment } from "@tengen/ai/protocol";
import { Switch } from "@tengen-agent/ui";
import { useTranslation } from "react-i18next";
import { endpointRequestPreview } from "./model-api-options";

/**
 * 端点 Base URL 的版本段自适应开关，只对 OpenAI 系与 Gemini 原生协议展示。
 * 未配置时视为开启；下方实时显示对话请求实际会发往的地址。
 */
export function EndpointVersionPathField({
	api,
	baseUrl,
	value,
	onChange,
	disabled,
}: {
	api: string;
	baseUrl: string;
	value: boolean | undefined;
	onChange: (autoVersionPath: boolean) => void;
	disabled: boolean;
}): JSX.Element | null {
	const { t } = useTranslation("settings");
	const segment = defaultEndpointVersionSegment(api);
	if (!segment) return null;
	const checked = value ?? true;
	const label = t("modelSettings.autoVersionPath", { segment });
	const preview = endpointRequestPreview(api, baseUrl, checked);
	return (
		<div className="min-w-0">
			<label className="flex min-w-0 items-center justify-between gap-3">
				<span className="text-xs font-medium text-foreground" title={t("modelSettings.autoVersionPathHint", { segment })}>
					{label}
				</span>
				<Switch aria-label={label} checked={checked} onCheckedChange={onChange} disabled={disabled} />
			</label>
			{preview && (
				<p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
					{t("modelSettings.requestUrlPreview", { url: preview })}
				</p>
			)}
		</div>
	);
}
