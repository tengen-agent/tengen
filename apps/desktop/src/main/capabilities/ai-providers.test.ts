import type { Api, Model } from "@tengen/ai";
import { describe, expect, it, vi } from "vitest";

vi.mock("../agent-runtime/host-services.js", () => ({
	getOrCreateSharedModelRuntime: vi.fn(),
}));
vi.mock("../models/model-settings-host.js", () => ({
	getDesktopModelSettingsService: vi.fn(),
}));

import { resolvePluginAiReasoning } from "./ai-providers.js";

function modelWith(
	overrides: Partial<Pick<Model<Api>, "api" | "reasoning" | "reasoningLevels" | "defaultReasoningLevel">>,
): Pick<Model<Api>, "api" | "reasoning" | "reasoningLevels" | "defaultReasoningLevel"> {
	return {
		api: "openai-responses",
		reasoning: true,
		...overrides,
	};
}

describe("resolvePluginAiReasoning", () => {
	it("resolves lowest to the model's own lowest level and omits none/off or non-reasoning models", () => {
		const terra = modelWith({
			reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
			defaultReasoningLevel: "high",
		});
		const glm = modelWith({ api: "zhipu-openai-completions" });
		const plain = modelWith({ reasoning: false });

		expect(resolvePluginAiReasoning(terra, "lowest")).toBe("low");
		expect(resolvePluginAiReasoning(glm, "lowest")).toBeUndefined();
		expect(resolvePluginAiReasoning(plain, "lowest")).toBeUndefined();
	});

	it("omits reasoning when requested is undefined, off, or none", () => {
		const terra = modelWith({
			reasoningLevels: ["low", "medium", "high"],
			defaultReasoningLevel: "high",
		});

		expect(resolvePluginAiReasoning(terra, undefined)).toBeUndefined();
		expect(resolvePluginAiReasoning(terra, "off")).toBeUndefined();
		expect(resolvePluginAiReasoning(terra, "none")).toBeUndefined();
	});

	it("passes through supported explicit levels and falls back to lowest for stale unsupported levels", () => {
		const terra = modelWith({
			reasoningLevels: ["low", "medium", "high"],
			defaultReasoningLevel: "high",
		});

		expect(resolvePluginAiReasoning(terra, "high")).toBe("high");
		expect(resolvePluginAiReasoning(terra, "minimal")).toBe("low");
	});
});
