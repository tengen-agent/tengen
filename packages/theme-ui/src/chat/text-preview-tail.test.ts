import { describe, expect, test } from "vitest";
import { previewTextTail } from "./text-preview-tail";

describe("previewTextTail", () => {
	test.each([
		["configuration and run bun install.", 24, "…and run bun install."],
		["请检查 configuration 并核对依赖", 16, "…并核对依赖"],
		["Inspect @shikijs/core now.", 19, "…@shikijs/core now."],
		["Inspect @shikijs/core now.", 14, "…now."],
		["Inspect .github now.", 13, "….github now."],
	])("keeps readable word or identifier boundaries in %s", (text, budget, expected) => {
		expect(previewTextTail(text, budget)).toBe(expected);
	});

	test("normalizes Markdown and whitespace before applying the budget", () => {
		expect(previewTextTail("**Checking**\n\n- Inspect `__init__.py`", 30)).toBe("Checking Inspect __init__.py");
	});

	test("does not split an emoji sequence or a combining accent", () => {
		const tail = "👩🏽‍💻e\u0301";
		expect(previewTextTail(`中英文混排${tail}`, 3)).toBe(`…${tail}`);
	});

	test("keeps useful context instead of a fragment of an oversized final path", () => {
		const path = `C:\\${"nested\\".repeat(10)}test_file.ts`;
		expect(previewTextTail(`Check this ${path}`, 16)).toBe("Check this…");
		expect(previewTextTail(path, 16)).toBe("…");
		expect(previewTextTail(`Check this (${path})`, 16)).toBe("Check this…");
		expect(previewTextTail("Check 1234567890", 10)).toBe("Check…");
		expect(previewTextTail(`Check ${path}, then test.`, 15)).toBe("…then test.");
	});

	test("counts the ellipsis against the budget, including the zero and one character cases", () => {
		expect(previewTextTail("中文内容", 3)).toBe("…内容");
		expect(previewTextTail("中文内容", 1)).toBe("…");
		expect(previewTextTail("中文内容", 0)).toBe("");
	});
});
