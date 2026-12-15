import type { ModelsConfigData } from "@preload/api.js";
import {
	type AnthropicThinkingProtocol,
	isAnthropicThinkingProtocol,
	supportsFineGrainedToolStreaming,
	supportsModelTransportPreference,
} from "@tengen/ai/protocol";
import type { TFunction } from "i18next";

export const RESPONSES_API = "openai-responses";
export const REMOVED_CODEX_API = "openai-codex-responses";

export type EndpointPreferences = Pick<
	ModelsConfigData["providers"][string],
	"transportPreference" | "fineGrainedToolStreaming"
>;

/** 自定义端点和预设共用序列化规则，避免换协议后保存隐藏字段。 */
export function endpointPreferences(endpoint: EndpointPreferences & { api: string }): EndpointPreferences {
	if (supportsFineGrainedToolStreaming(endpoint.api) && endpoint.fineGrainedToolStreaming !== undefined) {
		return { fineGrainedToolStreaming: endpoint.fineGrainedToolStreaming };
	}
	if (supportsModelTransportPreference(endpoint.api) && endpoint.transportPreference) {
		return { transportPreference: endpoint.transportPreference };
	}
	return {};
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
