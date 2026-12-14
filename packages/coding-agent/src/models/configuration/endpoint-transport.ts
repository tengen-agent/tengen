import { type ModelTransportPreference, supportsModelTransportPreference } from "@tengen/ai";

export const RETIRED_CODEX_API = "openai-codex-responses";

/** 模型可以覆盖 API，但不能自行启用或继承其他协议的端点偏好。 */
export function endpointTransport(
	endpoint: { readonly api?: string; readonly transportPreference?: ModelTransportPreference },
	modelApi: string,
): { transportPreference?: ModelTransportPreference } {
	return supportsModelTransportPreference(endpoint.api) && modelApi === endpoint.api && endpoint.transportPreference
		? { transportPreference: endpoint.transportPreference }
		: {};
}

/** 只修改宿主提供的原始配置草稿；宿主负责先保存端点，再清理全局旧键。 */
export function migrateLegacyModelTransport(providers: Record<string, unknown>, legacyTransport: unknown): boolean {
	if (legacyTransport !== "sse" && legacyTransport !== "auto" && legacyTransport !== "websocket") return false;
	const preference: ModelTransportPreference = legacyTransport === "sse" ? "sse" : "prefer-websocket";
	let changed = false;
	for (const provider of Object.values(providers)) {
		if (!provider || typeof provider !== "object" || Array.isArray(provider)) continue;
		const endpoint = provider as Record<string, unknown>;
		if (
			typeof endpoint.api !== "string" ||
			!supportsModelTransportPreference(endpoint.api) ||
			endpoint.transportPreference !== undefined
		)
			continue;
		if (endpoint.source !== undefined && endpoint.source !== "template") continue;
		endpoint.transportPreference = preference;
		changed = true;
	}
	return changed;
}
