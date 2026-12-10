import type { Api, Model } from "./types.js";

/**
 * Per-api-type reasoning-level preset. This is the "new model prefill + empty-list
 * fallback" source described in the reasoning-level design: it is a PRESET, not a
 * constraint — a model may override with its own `reasoningLevels`. When a model has
 * no explicit levels, consumers fall back to the preset for its api type.
 *
 * `levels` are the raw effort values passed through to the provider; `default` is the
 * level used when the user has not chosen one for the model.
 */
export interface ReasoningPreset {
	levels: string[];
	default: string;
}

export interface ModelReasoningInfo {
	/** Whether the model supports reasoning and has at least one selectable level. */
	readonly supported: boolean;
	/** Selectable reasoning levels in configured/preset order. */
	readonly levels: readonly string[];
	/** Model's configured/preset default reasoning level, or undefined for non-reasoning models. */
	readonly defaultLevel: string | undefined;
	/** Lowest selectable reasoning level (first item of levels), or undefined for non-reasoning models. */
	readonly lowestLevel: string | undefined;
	/**
	 * Lowest reasoning level to pass to provider requests.
	 * Returns undefined when the model does not support reasoning or its lowest level is "none"/"off".
	 */
	readonly lowestRequestLevel: string | undefined;
}

const EFFORT_STANDARD: ReasoningPreset = { levels: ["minimal", "low", "medium", "high"], default: "medium" };
const EFFORT_LMH: ReasoningPreset = { levels: ["low", "medium", "high"], default: "medium" };
const EFFORT_GLM: ReasoningPreset = { levels: ["none", "minimal", "low", "medium", "high", "max"], default: "high" };

const PRESETS: Partial<Record<Api, ReasoningPreset>> = {
	"openai-completions": EFFORT_STANDARD,
	"openai-responses": EFFORT_STANDARD,
	"azure-openai-responses": EFFORT_STANDARD,
	"openai-codex-responses": EFFORT_STANDARD,
	"qwen-openai-completions": EFFORT_LMH,
	"zai-openai-completions": EFFORT_GLM,
	"zhipu-openai-completions": EFFORT_GLM,
	"nvidia-openai-responses": EFFORT_LMH,
	"openai-completions-deepseek": { levels: ["high", "max"], default: "high" },
	"anthropic-messages": EFFORT_LMH,
	"bedrock-converse-stream": EFFORT_LMH,
	"google-generative-ai": EFFORT_LMH,
	"google-gemini-cli": EFFORT_LMH,
	"google-vertex": EFFORT_LMH,
};

/** Resolve the built-in reasoning preset for an api type, or undefined if none. */
export function getReasoningPreset(api: string): ReasoningPreset | undefined {
	return PRESETS[api as Api];
}

/** Resolve model declarations without inferring capabilities from a model name. */
export function getModelReasoningPreset(model: {
	api?: string;
	reasoning?: boolean;
	reasoningLevels?: readonly string[];
	defaultReasoningLevel?: string;
}): ReasoningPreset | undefined {
	if (!model.reasoning) return undefined;
	if (model.reasoningLevels?.length) {
		const levels = [...model.reasoningLevels];
		return {
			levels,
			default:
				model.defaultReasoningLevel && levels.includes(model.defaultReasoningLevel)
					? model.defaultReasoningLevel
					: levels[0],
		};
	}
	const preset = model.api ? getReasoningPreset(model.api) : undefined;
	return preset ? { levels: [...preset.levels], default: preset.default } : undefined;
}

/** Resolve model reasoning capabilities, default level, and lowest requestable level from one source of truth. */
export function getModelReasoningInfo(model: {
	api?: string;
	reasoning?: boolean;
	reasoningLevels?: readonly string[];
	defaultReasoningLevel?: string;
}): ModelReasoningInfo {
	const preset = getModelReasoningPreset(model);
	if (!preset || preset.levels.length === 0) {
		return {
			supported: false,
			levels: [],
			defaultLevel: undefined,
			lowestLevel: undefined,
			lowestRequestLevel: undefined,
		};
	}
	const lowestLevel = preset.levels[0];
	const lowestRequestLevel = lowestLevel === "off" || lowestLevel === "none" ? undefined : lowestLevel;
	return {
		supported: true,
		levels: preset.levels,
		defaultLevel: preset.default,
		lowestLevel,
		lowestRequestLevel,
	};
}

/** Lowest reasoning effort to send for lightweight auxiliary tasks; undefined means omit reasoning. */
export function getModelLowestReasoningLevel(model: {
	api?: string;
	reasoning?: boolean;
	reasoningLevels?: readonly string[];
	defaultReasoningLevel?: string;
}): string | undefined {
	return getModelReasoningInfo(model).lowestRequestLevel;
}

/** Presets describe choices, not a ceiling on provider-native effort values. */
export function resolveModelThinkingLevel(model: Pick<Model<Api>, "reasoning">, level: string): string {
	return model.reasoning ? level : "off";
}
