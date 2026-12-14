import { describe, expect, it } from "vitest";
import { classifyDesktopPackagingRisk } from "./desktop-packaging-scope.mjs";

describe("Desktop packaging risk classification", () => {
	it("requires packaged smoke for main, preload, packaging and remote changes", () => {
		const result = classifyDesktopPackagingRisk([
			"apps/desktop/src/main/remote-control/desktop-remote-pairing-service.ts",
			"apps/desktop/src/preload/api-types/remote-pairing.ts",
			"apps/desktop/scripts/prepare-pack.js",
			"apps/desktop/scripts/windows-sandbox-packaging.mjs",
			"apps/desktop/scripts/desktop-build-environment.mjs",
			"packages/remote-control/src/index.ts",
			".github/actions/prepare-windows-sandbox/action.yml",
		]);
		expect(result.packagedSmokeRequired).toBe(true);
		expect(result.reasons).toHaveLength(7);
	});

	it("rechecks the embedded CLI and dependency resolution without pulling in the isolated relay lockfile", () => {
		const paths = [
			".github/actions/install-pnpm-dependencies/action.yml",
			"apps/cli-host/scripts/compile-standalone.mjs",
			"apps/cli-host/src/cli.ts",
			"pnpm-lock.yaml",
			"pnpm-workspace.yaml",
		];
		expect(classifyDesktopPackagingRisk([...paths, "apps/remote-relay/pnpm-lock.yaml"])).toEqual({
			packagedSmokeRequired: true,
			reasons: paths,
		});
	});

	it("treats changes to the selected smoke platforms as packaging-sensitive", () => {
		const paths = ["scripts/quality/resolve-client-check-matrix.mjs", "scripts/release/client-build-profile.mjs"];
		expect(classifyDesktopPackagingRisk(paths)).toEqual({ packagedSmokeRequired: true, reasons: paths });
	});

	it("rechecks packaged artifacts when resource gates change", () => {
		const paths = ["apps/desktop/scripts/after-pack.mjs", "apps/desktop/scripts/packaged-resource-contract.mjs"];
		expect(classifyDesktopPackagingRisk(paths)).toEqual({ packagedSmokeRequired: true, reasons: paths });
	});

	it("rechecks packages when the native Git SSH bridge or its build changes", () => {
		const paths = ["apps/desktop/native/git-ssh/main.go", "apps/desktop/scripts/build-git-ssh.mjs"];
		expect(classifyDesktopPackagingRisk(paths)).toEqual({ packagedSmokeRequired: true, reasons: paths });
	});

	it("does not require packaged smoke for unrelated renderer work", () => {
		const result = classifyDesktopPackagingRisk(["apps/desktop/src/renderer/domains/conversation/ChatPage.tsx"]);
		expect(result).toEqual({ packagedSmokeRequired: false, reasons: [] });
	});

	it("normalizes Windows paths and removes duplicate reasons", () => {
		const result = classifyDesktopPackagingRisk([
			"apps\\desktop\\src\\main\\main.ts",
			"apps/desktop/src/main/main.ts",
		]);
		expect(result).toEqual({ packagedSmokeRequired: true, reasons: ["apps/desktop/src/main/main.ts"] });
	});
});
