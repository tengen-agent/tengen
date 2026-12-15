import type { ModelsConfigData } from "@preload/api.js";
import {
	type AnthropicThinkingProtocol,
	isAnthropicThinkingProtocol,
	resolveEndpointBaseUrl,
	supportsAutoVersionPath,
	supportsFineGrainedToolStreaming,
	supportsModelTransportPreference,
} from "@tengen/ai/protocol";
import type { TFunction } from "i18next";

export const RESPONSES_API = "openai-responses";
export const REMOVED_CODEX_API = "openai-codex-responses";

export type EndpointPreferences = Pick<
	ModelsConfigData["providers"][string],
	"transportPreference" | "fineGrainedToolStreaming" | "autoVersionPath"
>;

/** 自定义端点和预设共用序列化规则，避免换协议后保存隐藏字段。 */
export function endpointPreferences(endpoint: EndpointPreferences & { api: string }): EndpointPreferences {
	return {
		...(supportsFineGrainedToolStreaming(endpoint.api) && endpoint.fineGrainedToolStreaming !== undefined
			? { fineGrainedToolStreaming: endpoint.fineGrainedToolStreaming }
			: {}),
		...(supportsModelTransportPreference(endpoint.api) && endpoint.transportPreference
			? { transportPreference: endpoint.transportPreference }
			: {}),
		...(supportsAutoVersionPath(endpoint.api) && endpoint.autoVersionPath !== undefined
			? { autoVersionPath: endpoint.autoVersionPath }
			: {}),
	};
}

const RESPONSES_STYLE_APIS = new Set([RESPONSES_API, "nvidia-openai-responses"]);

/** 端点表单里展示的对话请求地址，与运行时共用 `resolveEndpointBaseUrl`；不适用或地址为空时返回 undefined。 */
export function endpointRequestPreview(api: string, baseUrl: string, autoVersionPath?: boolean): string | undefined {
	const trimmed = baseUrl.trim();
	if (!trimmed || !supportsAutoVersionPath(api)) return undefined;
	let root: URL;
	try {
		root = new URL(resolveEndpointBaseUrl(api, trimmed, autoVersionPath));
	} catch {
		return undefined;
	}
	const resource =
		api === "google-generative-ai"
			? "models/{model}:generateContent"
			: RESPONSES_STYLE_APIS.has(api)
				? "responses"
				: "chat/completions";
	return `${root.origin}${root.pathname.replace(/\/+$/, "")}/${resource}`;
}

export function thinkingProtocolSelect(
	t: TFunction<"settings">,
	value: AnthropicThinkingProtocol = "auto",
	disabled: boolean,
	onChange: (protocol: AnthropicThinkingProtocol) => void,
) {
	return {
		value,
		disabled,
		options: (["auto", "standard", "adaptive"] as const).map((protocol) => ({
			value: protocol,
			label: t(`thinkingProtocol.${protocol}`),
			title: t(`thinkingProtocol.hints.${protocol}`),
		})),
		onValueChange(next: string) {
			if (isAnthropicThinkingProtocol(next) && next !== value) onChange(next);
		},
	};
}

const API_GROUPS = [
	[RESPONSES_API, "openai-completions", "anthropic-messages", "google-generative-ai"],
	[
		"openai-completions-deepseek",
		"qwen-openai-completions",
		"zhipu-openai-completions",
		"zai-openai-completions",
		"nvidia-openai-responses",
	],
	["azure-openai-responses", "google-vertex", "bedrock-converse-stream", "google-gemini-cli"],
	["openai-images", "google-gemini-images"],
] as const;

export function apiLabel(api: string, t: TFunction<"settings">): string {
	if (api === REMOVED_CODEX_API) return t("modelSettings.removedApi");
	const known = API_GROUPS.flat().find((value) => value === api);
	return known ? t(`modelApi.${known}`) : api;
}

/** 下拉保持自定义协议原值，但已移除协议只能提示重新配置，不能重新选择。 */
export function buildModelApiOptions(currentApi: string, t: TFunction<"settings">, inheritLabel?: string) {
	const options: { value: string; label: string; group?: string }[] = API_GROUPS.flatMap((group) =>
		group.map((value) => ({ value, group: group[0], label: t(`modelApi.${value}`) })),
	);
	if (inheritLabel !== undefined) options.unshift({ value: "", label: inheritLabel });
	if (currentApi && currentApi !== REMOVED_CODEX_API && !options.some(({ value }) => value === currentApi)) {
		options.push({ value: currentApi, label: currentApi });
	}
	return options;
}
