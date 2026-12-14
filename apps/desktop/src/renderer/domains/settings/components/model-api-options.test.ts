import { getApiProviders, registerBuiltInApiProviders } from "@tengen/ai";
import { createInstance } from "i18next";
import { expect, it } from "vitest";
import settingsEn from "@/shared/i18n/locales/en/settings.json";
import settingsZh from "@/shared/i18n/locales/zh/settings.json";
import { IMAGE_ONLY_MODEL_APIS } from "../../../../shared/image-generation-models";
import { apiLabel, buildModelApiOptions } from "./model-api-options";

const i18n = createInstance();
await i18n.init({ lng: "zh", resources: { zh: { settings: settingsZh }, en: { settings: settingsEn } } });
const t = i18n.getFixedT("zh", "settings");

it("keeps the four protocol groups in product order with translated names", () => {
	const options = buildModelApiOptions("openai-responses", t);
	expect(options.map(({ label }) => label)).toEqual([
		"OpenAI Responses",
		"OpenAI Chat Completions",
		"Anthropic Messages",
		"Google Gemini",
		"DeepSeek",
		"Qwen",
		"智谱 AI",
		"Z.ai",
		"NVIDIA",
		"Azure OpenAI Responses",
		"Google Vertex AI",
		"Amazon Bedrock Converse",
		"Google Gemini CLI",
		"OpenAI Images",
		"Google Gemini Images",
	]);
	expect(new Set(options.map(({ group }) => group)).size).toBe(4);
	const en = i18n.getFixedT("en", "settings");
	for (const { value, label } of options) {
		expect(apiLabel(value, t)).toBe(label);
		expect(apiLabel(value, en)).toBe(value === "zhipu-openai-completions" ? "Zhipu AI" : label);
	}
});

it("puts inheritance first for models and keeps unknown custom APIs without offering the retired Codex API", () => {
	const inherited = buildModelApiOptions("", t, "继承端点");
	expect(inherited[0]).toEqual({ value: "", label: "继承端点" });
	expect(inherited.slice(1)).toEqual(buildModelApiOptions("anthropic-messages", t));
	for (const inheritLabel of [undefined, "继承端点"]) {
		expect(buildModelApiOptions("my-custom-api", t, inheritLabel).at(-1)).toEqual({
			value: "my-custom-api",
			label: "my-custom-api",
		});
		expect(buildModelApiOptions("openai-codex-responses", t, inheritLabel).map(({ value }) => value)).not.toContain(
			"openai-codex-responses",
		);
	}
});

it("offers the built-in @tengen/ai APIs plus dedicated image-only endpoint APIs", () => {
	registerBuiltInApiProviders();
	const expected = [...getApiProviders().map((provider) => provider.api), ...IMAGE_ONLY_MODEL_APIS].sort();
	expect(
		buildModelApiOptions("", t)
			.map((option) => option.value)
			.sort(),
	).toEqual(expected);
});
