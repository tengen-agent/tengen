import { describe, expect, it } from "vitest";
import { resolveReleasePageUrl, resolveUpdaterMode } from "./updater-build-config.js";

describe("resolveUpdaterMode", () => {
	it("selects manual updates for a packaged ad-hoc Mac even if the engine would be active", () => {
		expect(
			resolveUpdaterMode({
				isPackaged: true,
				platform: "darwin",
				macSigningMode: "adhoc",
				isUpdaterActive: () => true,
			}),
		).toBe("manual");
	});

	it.each([
		["win32", true, "adhoc", true, "in-app"],
		["darwin", true, undefined, true, "in-app"],
		["linux", true, undefined, false, "external"],
		["darwin", false, "adhoc", true, "development"],
	] as const)("keeps the existing %s updater behavior", (platform, isPackaged, macSigningMode, active, expected) => {
		expect(resolveUpdaterMode({ isPackaged, platform, macSigningMode, isUpdaterActive: () => active })).toBe(
			expected,
		);
	});
});

describe("resolveReleasePageUrl", () => {
	it("uses the selected GitHub owner and repo, trimming both as the build feed does", () => {
		expect(resolveReleasePageUrl(" example-org ", " my.tengen_client ")).toBe(
			"https://github.com/example-org/my.tengen_client/releases",
		);
	});

	it("retains the official default and rejects invalid GitHub path segments", () => {
		const official = "https://github.com/tengen-agent/tengen/releases";
		expect(resolveReleasePageUrl()).toBe(official);
		expect(resolveReleasePageUrl("example/..", "..")).toBe(official);
	});
});
