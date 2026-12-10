import { describe, expect, it } from "vitest";
import { matchTrigger } from "./trigger";

describe("matchTrigger", () => {
	it.each([
		["/", { kind: "slash", query: "", length: 1 }],
		["已有描述 /", { kind: "slash", query: "", length: 1 }],
		["plain text /my-skill", { kind: "slash", query: "my-skill", length: 9 }],
		["第一行\n/skill", { kind: "slash", query: "skill", length: 6 }],
		["/安装能力", { kind: "slash", query: "安装能力", length: 5 }],
		["/plugin:my-skill", { kind: "slash", query: "plugin:my-skill", length: 16 }],
		["@", { kind: "at", query: "", length: 1 }],
		["请让@research", { kind: "at", query: "research", length: 9 }],
		["plain text@builder", { kind: "at", query: "builder", length: 8 }],
		["附上@src/file.ts", { kind: "at", query: "src/file.ts", length: 12 }],
		["鱼篓/背包@research", { kind: "at", query: "research", length: 9 }],
	])("recognizes a valid trailing trigger typed or pasted: %s", (text, expected) => {
		expect(matchTrigger(text)).toEqual(expected);
	});

	it.each([
		"鱼篓/背包",
		"已有描述/",
		"plain text/my-skill",
		"src/index.ts",
		"api/v1",
		"/背包，",
		"/foo,bar",
		"/foo。",
		"/foo)",
		"//comment",
		"2026/07/30",
		"https://example.com",
		"foo//bar",
		"a@b.com",
		"support@example.co.uk",
		"@@research",
	])(
		"does not treat inline slash text, punctuation-terminated slash, date, URL, email, or repeated symbol as a trigger: %s",
		(text) => {
			expect(matchTrigger(text)).toBeNull();
		},
	);

	it.each(["请让@research 处理", "调用 /skill 后继续", "普通文本"])(
		"only matches a trigger immediately before the caret: %s",
		(text) => {
			expect(matchTrigger(text)).toBeNull();
		},
	);

	it("returns the active trigger again after deleting and retyping it", () => {
		expect(matchTrigger("已有描述@research")).toEqual({ kind: "at", query: "research", length: 9 });
		expect(matchTrigger("已有描述")).toBeNull();
		expect(matchTrigger("已有描述@research")).toEqual({ kind: "at", query: "research", length: 9 });
	});
});
