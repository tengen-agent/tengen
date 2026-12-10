import { describe, expect, test } from "vitest";
import { advanceThinkingExcerpt, thinkingExcerpt } from "./thinking-excerpt";

describe("thinking excerpt", () => {
	test("advances the update watermark only in complete 24-code-point batches", () => {
		const text = "abcdefghij".repeat(5);
		expect(advanceThinkingExcerpt(text.slice(0, 23), 0)).toBe(0);
		expect(advanceThinkingExcerpt(text, 0)).toBe(48);
		expect(advanceThinkingExcerpt(text, 48)).toBe(48);
	});

	test("counts code points, not UTF-16 units, when advancing the watermark", () => {
		expect(advanceThinkingExcerpt("😀".repeat(3), 0, 3)).toBe(6);
		expect(advanceThinkingExcerpt("思考".repeat(6), 0, 12)).toBe(12);
	});

	test("hides a growing final word, then shows it when delimited or when thinking ends", () => {
		expect(thinkingExcerpt("Check the configu", true)).toBe("Check the");
		expect(thinkingExcerpt("Check the configuration ", true)).toBe("Check the configuration");
		expect(thinkingExcerpt("Check `events.ts`", true)).toBe("Check events.ts");
		expect(thinkingExcerpt("Check the **configuration**", true)).toBe("Check the configuration");
		expect(thinkingExcerpt("Check the configuration", false)).toBe("Check the configuration");
	});

	test("lets the preview retain 72 graphemes independently of commit cadence", () => {
		const text = "思考".repeat(37);
		expect(thinkingExcerpt(text, true)).toBe(`…${text.slice(-71)}`);
		expect(thinkingExcerpt(text, false)).toBe(`…${text.slice(-71)}`);
	});
});
