import type { Model, StreamOptions } from "../../types.js";
import {
	type ClaudeEffort,
	mapClaudeThinkingLevelToEffort,
	supportsClaudeAdaptiveThinking,
} from "../claude-thinking.js";

export type AnthropicEffort = ClaudeEffort;

export interface AnthropicOptions extends StreamOptions {
	thinkingEnabled?: boolean;
	thinkingBudgetTokens?: number;
	effort?: AnthropicEffort;
	interleavedThinking?: boolean;
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
}

/** 档位转预算和最终请求必须使用同一种协议，不能分别根据模型名猜测。 */
export function resolveAnthropicThinkingProtocol(
	model: Pick<Model<"anthropic-messages">, "id" | "thinkingProtocol">,
): "standard" | "adaptive" {
	if (model.thinkingProtocol === "standard" || model.thinkingProtocol === "adaptive") return model.thinkingProtocol;
	return supportsClaudeAdaptiveThinking(model.id) ? "adaptive" : "standard";
}

export const mapThinkingLevelToEffort = mapClaudeThinkingLevelToEffort;
