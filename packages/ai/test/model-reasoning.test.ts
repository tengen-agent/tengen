import { describe, expect, it } from "vitest";
import {
	getModelLowestReasoningLevel,
	getModelReasoningInfo,
	getModelReasoningPreset,
	resolveModelThinkingLevel,
} from "../src/reasoning-presets.js";

describe("model reasoning declarations", () => {
	it("uses explicit levels and a valid default without imposing a fixed vocabulary", () => {
		expect(
			getModelReasoningPreset({
				reasoning: true,
				api: "openai-responses",
				reasoningLevels: ["high", "xhigh", "future-effort"],
				defaultReasoningLevel: "xhigh",
			}),
		).toEqual({ levels: ["high", "xhigh", "future-effort"], default: "xhigh" });
		expect(
			getModelReasoningPreset({ reasoning: true, reasoningLevels: ["xhigh"], defaultReasoningLevel: "invalid" })
				?.default,
		).toBe("xhigh");
	});
	it("uses API presets only as choices, never as an execution ceiling", () => {
		expect(
			getModelReasoningPreset({ reasoning: true, api: "openai-responses", reasoningLevels: [] })?.levels,
		).toEqual(["minimal", "low", "medium", "high"]);
		expect(resolveModelThinkingLevel({ reasoning: true }, "xhigh")).toBe("xhigh");
		expect(resolveModelThinkingLevel({ reasoning: true }, "custom-max")).toBe("custom-max");
		expect(getModelReasoningPreset({ reasoning: false, reasoningLevels: ["xhigh"] })).toBeUndefined();
		expect(resolveModelThinkingLevel({ reasoning: false }, "xhigh")).toBe("off");
	});
	it("reports lowest and default reasoning levels and omits request effort for none/off or non-reasoning models", () => {
		expect(
			getModelReasoningInfo({
				reasoning: true,
				api: "openai-responses",
				reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
				defaultReasoningLevel: "high",
			}),
		).toEqual({
			supported: true,
			levels: ["low", "medium", "high", "xhigh", "max"],
			defaultLevel: "high",
			lowestLevel: "low",
			lowestRequestLevel: "low",
		});
		expect(getModelLowestReasoningLevel({ reasoning: true, api: "zhipu-openai-completions" })).toBeUndefined();
		expect(
			getModelReasoningInfo({
				reasoning: true,
				api: "openai-responses",
				reasoningLevels: ["none", "low", "high"],
				defaultReasoningLevel: "high",
			}),
		).toEqual({
			supported: true,
			levels: ["none", "low", "high"],
			defaultLevel: "high",
			lowestLevel: "none",
			lowestRequestLevel: undefined,
		});
		expect(getModelReasoningInfo({ reasoning: false, api: "openai-responses" })).toEqual({
			supported: false,
			levels: [],
			defaultLevel: undefined,
			lowestLevel: undefined,
			lowestRequestLevel: undefined,
		});
		expect(getModelLowestReasoningLevel({ reasoning: true, api: "openai-responses" })).toBe("minimal");
		expect(getModelLowestReasoningLevel({ reasoning: true, api: "anthropic-messages" })).toBe("low");
	});
});
