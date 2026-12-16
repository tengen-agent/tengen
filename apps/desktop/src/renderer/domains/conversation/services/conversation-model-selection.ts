import { reasoningByModelAtom } from "@shared/store/atoms";
import { getDefaultStore } from "jotai";

/** 已暂存的消息可能不再使用当前选中模型，档位必须按提交的模型取。 */
export function readConversationModelSelection(modelKey: string | null) {
	if (!modelKey) return undefined;
	const reasoning = getDefaultStore().get(reasoningByModelAtom)[modelKey];
	return { modelKey, ...(reasoning ? { reasoning } : {}) };
}
