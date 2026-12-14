import { expect, test } from "vitest";
import { resolveMainBundleExternals, resolvePackagedNativeDependencies } from "./packaged-native-dependencies.mjs";

test("keeps the JSX parser out of the ESM bundle and stages it for every platform", () => {
	expect(resolveMainBundleExternals()).toContain("@typescript/typescript6");
	expect(resolveMainBundleExternals()).not.toContain("typescript");
	for (const platform of ["darwin", "win32", "linux"]) {
		const result = resolvePackagedNativeDependencies(new Set([platform]));
		expect(result.required, `${platform} must stage the JSX parser`).toContain("@typescript/typescript6");
		expect(result.required).not.toContain("typescript");
		expect(result.asarUnpack.some((pattern) => pattern.includes("typescript"))).toBe(false);
	}
});
