import { describe, expect, it } from "vitest";
import {
	fromPortableTengenPath,
	isPortableTengenPath,
	rewriteLegacyHomePathToPortable,
	TENGEN_HOME_TOKEN,
	toPortableTengenPath,
} from "../src/index.js";

describe("portable-path encoding and decoding", () => {
	it("encodes managed paths inside Windows TENGEN_HOME regardless of drive letter casing", () => {
		const home = "C:\\Users\\xiao\\.tengen";
		expect(toPortableTengenPath("c:\\Users\\xiao\\.tengen\\conversation\\.tengen\\sessions\\s1.jsonl", home)).toBe(
			"$TENGEN_HOME/conversation/.tengen/sessions/s1.jsonl",
		);
		expect(toPortableTengenPath("C:\\Users\\xiao\\.tengen", home)).toBe(TENGEN_HOME_TOKEN);
	});

	it("does not misclassify sibling directories with a shared prefix", () => {
		const home = "C:\\Users\\xiao\\.tengen";
		const sibling = "C:\\Users\\xiao\\.tengen-dev\\conversation\\s1.jsonl";
		expect(toPortableTengenPath(sibling, home)).toBe(sibling);
	});

	it("preserves external paths, ssh URIs, and already-portable paths", () => {
		const home = "C:\\Users\\xiao\\.tengen";
		expect(toPortableTengenPath("D:\\Projects\\my-app", home)).toBe("D:\\Projects\\my-app");
		expect(toPortableTengenPath("ssh://devbox/home/me/repo", home)).toBe("ssh://devbox/home/me/repo");
		expect(toPortableTengenPath("$TENGEN_HOME/workspace/demo", home)).toBe("$TENGEN_HOME/workspace/demo");
	});

	it("decodes portable paths to the active TENGEN_HOME and preserves legacy absolute paths", () => {
		const newHome = "D:\\TengenData";
		expect(fromPortableTengenPath("$TENGEN_HOME/conversation/abc", newHome)).toBe(
			"D:\\TengenData\\conversation\\abc",
		);
		expect(fromPortableTengenPath("$TENGEN_HOME", newHome)).toBe("D:\\TengenData");
		expect(fromPortableTengenPath("C:\\Users\\xiao\\.tengen\\legacy.jsonl", newHome)).toBe(
			"C:\\Users\\xiao\\.tengen\\legacy.jsonl",
		);
		expect(fromPortableTengenPath("ssh://host/repo", newHome)).toBe("ssh://host/repo");
	});

	it("rejects path traversal segments escaping TENGEN_HOME", () => {
		const escaped = "$TENGEN_HOME/../../Windows/System32";
		expect(isPortableTengenPath(escaped)).toBe(true);
		expect(fromPortableTengenPath(escaped, "D:\\TengenData")).toBe(escaped);
	});

	it("rewrites legacy absolute paths into portable token form during migration", () => {
		const oldHome = "C:\\Users\\xiao\\.tengen";
		expect(rewriteLegacyHomePathToPortable("C:\\Users\\xiao\\.tengen\\workspace\\app", oldHome)).toBe(
			"$TENGEN_HOME/workspace/app",
		);
		expect(rewriteLegacyHomePathToPortable("E:\\External\\repo", oldHome)).toBe("E:\\External\\repo");
		expect(rewriteLegacyHomePathToPortable("$TENGEN_HOME/workspace/app", oldHome)).toBe("$TENGEN_HOME/workspace/app");
	});
});
