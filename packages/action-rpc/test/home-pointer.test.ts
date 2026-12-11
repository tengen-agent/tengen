import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	clearPendingHomeMigration,
	getBootstrapPointerFilePath,
	getTengenHomeEnvOverride,
	getTengenHomePath,
	getUserConfigBaseDir,
	readPendingHomeMigration,
	readTengenBootstrapPointer,
	resolveUpdateCacheDir,
	resolveWindowsUpdateStoreRoot,
	writePendingHomeMigration,
	writeTengenBootstrapPointer,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tengen-home-pointer-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("home-pointer and TENGEN_HOME resolution priority", () => {
	it("follows TENGEN_HOME > TENGEN_CONFIG_DIR > home-pointer.json > default ~/.tengen", () => {
		const sandbox = createTempDir();
		const homeDir = join(sandbox, "user-home");
		const bootstrapDir = join(sandbox, "bootstrap");
		const customHome = join(sandbox, "custom-data");
		const envHome = join(sandbox, "env-data");

		writeTengenBootstrapPointer(
			{
				tengenHome: customHome,
				updateDirsFollowHome: true,
			},
			{ env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir }, homeDir },
		);

		// 1. TENGEN_HOME wins over everything
		expect(
			getTengenHomePath({
				env: {
					TENGEN_HOME: envHome,
					TENGEN_CONFIG_DIR: ".tengen-dev",
					TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir,
				},
				homeDir,
			}),
		).toBe(envHome);
		expect(getTengenHomeEnvOverride({ TENGEN_HOME: envHome, TENGEN_CONFIG_DIR: ".tengen-dev" })).toBe("TENGEN_HOME");

		// 2. TENGEN_CONFIG_DIR bypasses home-pointer.json (protects dev/E2E isolation)
		expect(
			getTengenHomePath({
				env: {
					TENGEN_CONFIG_DIR: ".tengen-dev",
					TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir,
				},
				homeDir,
			}),
		).toBe(join(homeDir, ".tengen-dev"));
		expect(getTengenHomeEnvOverride({ TENGEN_CONFIG_DIR: ".tengen-dev" })).toBe("TENGEN_CONFIG_DIR");

		// 3. home-pointer.json takes effect when neither env var is set
		expect(
			getTengenHomePath({
				env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir },
				homeDir,
			}),
		).toBe(customHome);
		expect(getTengenHomeEnvOverride({})).toBeUndefined();

		// 4. Default ~/.tengen when no pointer exists
		expect(
			getTengenHomePath({
				env: { TENGEN_BOOTSTRAP_CONFIG_DIR: join(sandbox, "missing-bootstrap") },
				homeDir,
			}),
		).toBe(join(homeDir, ".tengen"));
	});

	it("round-trips bootstrap pointer including legacyCleanupItems and pending migration", () => {
		const sandbox = createTempDir();
		const bootstrapDir = join(sandbox, "bootstrap");
		const env = { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir };

		writeTengenBootstrapPointer(
			{
				tengenHome: "D:\\TengenData",
				updateDirsFollowHome: false,
				updateCacheDir: "E:\\Updates\\Cache",
				updateStoreRoot: "E:\\Updates\\Store",
				legacyCleanupItems: [
					{
						id: "legacy-1",
						kind: "legacy-user-data",
						path: "C:\\Users\\demo\\AppData\\Roaming\\Tengen",
						migratedAt: "2026-12-11T10:00:00.000Z",
						preserveBootstrapFiles: true,
					},
				],
			},
			{ env },
		);

		const loaded = readTengenBootstrapPointer({ env });
		expect(loaded).not.toBeNull();
		expect(loaded?.tengenHome).toBe("D:\\TengenData");
		expect(loaded?.updateCacheDir).toBe("E:\\Updates\\Cache");
		expect(loaded?.updateStoreRoot).toBe("E:\\Updates\\Store");
		expect(loaded?.legacyCleanupItems).toHaveLength(1);
		expect(loaded?.legacyCleanupItems?.[0]?.preserveBootstrapFiles).toBe(true);
		expect(getBootstrapPointerFilePath({ env })).toBe(join(bootstrapDir, "home-pointer.json"));

		writePendingHomeMigration(
			{
				fromHome: "C:\\Users\\demo\\.tengen",
				toHome: "D:\\TengenData",
				mode: "copy-and-switch",
				updateDirsFollowHome: true,
				legacyUserDataDir: "C:\\Users\\demo\\AppData\\Roaming\\Tengen",
			},
			{ env },
		);
		const pending = readPendingHomeMigration({ env });
		expect(pending?.fromHome).toBe("C:\\Users\\demo\\.tengen");
		expect(pending?.toHome).toBe("D:\\TengenData");
		expect(pending?.mode).toBe("copy-and-switch");

		clearPendingHomeMigration({ env });
		expect(readPendingHomeMigration({ env })).toBeNull();
	});

	it("resolves update cache and Windows update store directories following pointer or explicit overrides", () => {
		const sandbox = createTempDir();
		const bootstrapDir = join(sandbox, "bootstrap");
		const homeDir = join(sandbox, "user-home");
		const localAppData = join(sandbox, "local-app-data");
		const customHome = join(sandbox, "custom-home");

		// Default (no pointer) -> system defaults
		expect(
			resolveUpdateCacheDir(join(homeDir, ".tengen"), {
				env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir, LOCALAPPDATA: localAppData },
				platform: "win32",
				homeDir,
			}),
		).toBe(join(localAppData, "tengen-updater"));
		expect(
			resolveWindowsUpdateStoreRoot(join(homeDir, ".tengen"), {
				env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir, LOCALAPPDATA: localAppData },
				platform: "win32",
				homeDir,
			}),
		).toBe(join(localAppData, "Tengen"));

		// Pointer with custom tengenHome and followHome=true -> <tengenHome>/updates/*
		writeTengenBootstrapPointer(
			{ tengenHome: customHome, updateDirsFollowHome: true },
			{ env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir } },
		);
		expect(
			resolveUpdateCacheDir(customHome, {
				env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir, LOCALAPPDATA: localAppData },
				platform: "win32",
				homeDir,
			}),
		).toBe(join(customHome, "updates", "cache"));
		expect(
			resolveWindowsUpdateStoreRoot(customHome, {
				env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir, LOCALAPPDATA: localAppData },
				platform: "win32",
				homeDir,
			}),
		).toBe(join(customHome, "updates", "store"));

		// Pointer with explicit updateCacheDir and followHome=false
		const customCache = join(sandbox, "separate-cache");
		writeTengenBootstrapPointer(
			{ tengenHome: customHome, updateDirsFollowHome: false, updateCacheDir: customCache },
			{ env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir } },
		);
		expect(
			resolveUpdateCacheDir(customHome, {
				env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir, LOCALAPPDATA: localAppData },
				platform: "win32",
				homeDir,
			}),
		).toBe(customCache);
	});

	it("computes cross-platform user config base directories matching Go os.UserConfigDir", () => {
		expect(getUserConfigBaseDir({ platform: "win32", env: { APPDATA: "C:\\Users\\a\\AppData\\Roaming" } })).toBe(
			"C:\\Users\\a\\AppData\\Roaming",
		);
		expect(getUserConfigBaseDir({ platform: "darwin", homeDir: "/Users/a", env: {} })).toBe(
			join("/Users/a", "Library", "Application Support"),
		);
		expect(getUserConfigBaseDir({ platform: "linux", homeDir: "/home/a", env: { XDG_CONFIG_HOME: "/xdg" } })).toBe(
			"/xdg",
		);
		expect(getUserConfigBaseDir({ platform: "linux", homeDir: "/home/a", env: {} })).toBe(join("/home/a", ".config"));
	});
});
