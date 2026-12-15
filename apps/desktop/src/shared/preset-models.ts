import { isAnthropicMessagesApi } from "@tengen/ai/protocol";
import type { ModelsConfigData } from "../preload/api-types/models.js";

type ModelDefinition = NonNullable<ModelsConfigData["providers"][string]["models"]>[number];

/** 同一端点刷新目录时保留本地顺序和用户配置，其他元数据以上游为准。 */
export function mergePreservingPresetModelOrder(
	existing: readonly ModelDefinition[] | undefined,
	incoming: readonly ModelDefinition[],
	providerApi?: string,
): ModelDefinition[] {
	if (!existing?.length) return [...incoming];
	const byId = new Map(incoming.map((item) => [item.id, item]));
	const merged: ModelDefinition[] = [];
	for (const previous of existing) {
		const refreshed = byId.get(previous.id);
		if (!refreshed) continue;
		byId.delete(previous.id);
		const next = { ...refreshed };
		if (previous.imageGeneration && !next.imageGeneration) next.imageGeneration = { ...previous.imageGeneration };
		if (
			previous.thinkingProtocol &&
			previous.thinkingProtocol !== "auto" &&
			isAnthropicMessagesApi(previous.api || providerApi) &&
			isAnthropicMessagesApi(next.api || providerApi)
		) {
			next.thinkingProtocol = previous.thinkingProtocol;
		}
		merged.push(next);
	}
	return [...merged, ...byId.values()];
}
