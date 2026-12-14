import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./lib.mjs";

const desktopDir = join(repoRoot, "apps/desktop");

describe("Desktop WDIO packaged E2E contracts", () => {
	it("runs the Node contracts for Electron E2E service options and packaged binary resolution", () => {
		const result = spawnSync(
			process.execPath,
			["--test", "scripts/electron-e2e-service-options.node-test.mjs", "scripts/packaged-e2e-binary.node-test.mjs"],
			{ cwd: desktopDir, encoding: "utf8" },
		);
		if (result.error) throw result.error;
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	});

	it("uses the exact Desktop Electron release for the isolated WebRTC test host", () => {
		const remoteDir = join(repoRoot, "packages/remote-desktop");
		const version = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")).devDependencies.electron;
		expect(version).toMatch(/^\d+\.\d+\.\d+$/);
		for (const dir of [desktopDir, remoteDir]) {
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			expect(manifest.devDependencies.electron).toBe(version);
			expect(createRequire(join(dir, "package.json"))("electron/package.json").version).toBe(version);
		}
	});

	it("keeps @wdio/native-utils aligned with @wdio/electron-service and loadable by Node", async () => {
		const electronServiceManifest = JSON.parse(
			readFileSync(join(desktopDir, "node_modules/@wdio/electron-service/package.json"), "utf8"),
		);
		const nativeUtilsManifest = JSON.parse(
			readFileSync(join(desktopDir, "node_modules/@wdio/native-utils/package.json"), "utf8"),
		);
		const expectedNativeUtils = electronServiceManifest.dependencies?.["@wdio/native-utils"];

		expect(typeof expectedNativeUtils).toBe("string");
		if (/^\d+\.\d+\.\d+$/.test(expectedNativeUtils)) {
			expect(nativeUtilsManifest.version).toBe(expectedNativeUtils);
		}

		const desktopRequire = createRequire(join(desktopDir, "package.json"));
		const entry = desktopRequire.resolve("@wdio/electron-service");
		const mod = await import(pathToFileURL(entry).href);
		expect(mod.launcher).toBeDefined();
		expect(mod.default).toBeDefined();
	});
});
