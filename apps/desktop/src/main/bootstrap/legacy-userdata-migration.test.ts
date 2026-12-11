import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTengenBootstrapPointer } from "@tengen/action-rpc";
import { afterEach, describe, expect, it } from "vitest";
import { isDesktopCliInvocation } from "./cli-detection.js";
import {
	LEGACY_USERDATA_MIGRATED_MARKER,
	migrateLegacyUserDataIfNeeded,
	shouldRedirectPackagedUserData,
} from "./legacy-userdata-migration.js";
import {
	createConfiguredElectronUpdater,
	resolveEffectiveElectronUpdaterCacheDir,
	resolveElectronUpdaterBaseCachePath,
} from "./updater-cache-config.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tengen-phase3-bootstrap-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Phase 3 legacy userData migration & bootstrap helpers", () => {
	it("copies core Chromium state including Local State, skips rebuildable caches and protected bootstrap files, and registers legacy cleanup without deleting source", () => {
		const sandbox = createTempDir();
		const legacyDir = join(sandbox, "Roaming", "Tengen");
		const targetDir = join(sandbox, "TengenData", "electron-user-data");
		const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: legacyDir } };

		mkdirSync(join(legacyDir, "Local Storage", "leveldb"), { recursive: true });
		mkdirSync(join(legacyDir, "Network"), { recursive: true });
		mkdirSync(join(legacyDir, "Cache", "Cache_Data"), { recursive: true });
		mkdirSync(join(legacyDir, "Code Cache", "js"), { recursive: true });
		writeFileSync(join(legacyDir, "Local State"), '{"os_crypt":{"encrypted_key":"abc"}}', "utf8");
		writeFileSync(join(legacyDir, "window-placement.json"), '{"x":10}', "utf8");
		writeFileSync(join(legacyDir, "Local Storage", "leveldb", "000001.ldb"), "ls", "utf8");
		writeFileSync(join(legacyDir, "Network", "Cookies"), "cookies", "utf8");
		writeFileSync(join(legacyDir, "Cache", "Cache_Data", "blob"), "cache", "utf8");
		writeFileSync(join(legacyDir, "Code Cache", "js", "entry"), "code-cache", "utf8");
		writeFileSync(
			join(legacyDir, "home-pointer.json"),
			'{"schemaVersion":1,"updatedAt":"2026-01-01T00:00:00Z"}',
			"utf8",
		);

		const result = migrateLegacyUserDataIfNeeded({
			legacyUserDataDir: legacyDir,
			targetUserDataDir: targetDir,
			bootstrapOptions,
		});

		expect(result.status).toBe("migrated");
		// Core files copied
		expect(readFileSync(join(targetDir, "Local State"), "utf8")).toContain("encrypted_key");
		expect(readFileSync(join(targetDir, "window-placement.json"), "utf8")).toBe('{"x":10}');
		expect(existsSync(join(targetDir, "Local Storage", "leveldb", "000001.ldb"))).toBe(true);
		expect(existsSync(join(targetDir, "Network", "Cookies"))).toBe(true);
		expect(existsSync(join(targetDir, LEGACY_USERDATA_MIGRATED_MARKER))).toBe(true);

		// Caches & bootstrap pointer NOT copied
		expect(existsSync(join(targetDir, "Cache"))).toBe(false);
		expect(existsSync(join(targetDir, "Code Cache"))).toBe(false);
		expect(existsSync(join(targetDir, "home-pointer.json"))).toBe(false);

		// Legacy directory is NOT deleted automatically; instead registered for optional cleanup with preserveBootstrapFiles=true
		expect(existsSync(join(legacyDir, "Local State"))).toBe(true);
		const pointer = readTengenBootstrapPointer(bootstrapOptions);
		expect(pointer?.legacyCleanupItems).toHaveLength(1);
		expect(pointer?.legacyCleanupItems?.[0]).toMatchObject({
			kind: "legacy-user-data",
			path: legacyDir,
			preserveBootstrapFiles: true,
		});

		// Second call is idempotent
		const second = migrateLegacyUserDataIfNeeded({
			legacyUserDataDir: legacyDir,
			targetUserDataDir: targetDir,
			bootstrapOptions,
		});
		expect(second.status).toBe("already-migrated");
	});

	it("decides when to redirect packaged userData without breaking CLI, dev, or E2E overrides", () => {
		expect(
			shouldRedirectPackagedUserData({
				isCliMode: false,
				isPackaged: true,
				argv: ["Tengen.exe"],
				env: {},
			}),
		).toBe(true);
		expect(
			shouldRedirectPackagedUserData({
				isCliMode: true,
				isPackaged: true,
				argv: ["Tengen.exe", "--agent-rpc"],
				env: {},
			}),
		).toBe(false);
		expect(
			shouldRedirectPackagedUserData({
				isCliMode: false,
				isPackaged: true,
				argv: ["Tengen.exe", "--user-data-dir=C:\\e2e"],
				env: {},
			}),
		).toBe(false);
		expect(
			shouldRedirectPackagedUserData({
				isCliMode: false,
				isPackaged: false,
				argv: ["electron", "."],
				env: { TENGEN_CONFIG_DIR: ".tengen-dev" },
			}),
		).toBe(false);
	});

	it("detects CLI invocations accurately without importing main business modules", () => {
		expect(isDesktopCliInvocation(["Tengen.exe"])).toBe(false);
		expect(isDesktopCliInvocation(["Tengen.exe", "tengen://open"])).toBe(false);
		expect(isDesktopCliInvocation(["Tengen.exe", "--agent-rpc", "--mode", "rpc"])).toBe(true);
		expect(isDesktopCliInvocation(["Tengen.exe", "action", "search", "theme"])).toBe(true);
		expect(isDesktopCliInvocation(["Tengen.exe", "ocr", "pdf"])).toBe(true);
		expect(isDesktopCliInvocation(["Tengen.exe", "--help"])).toBe(true);
	});

	it("resolves electron-updater baseCachePath without double-nesting tengen-updater", () => {
		expect(resolveElectronUpdaterBaseCachePath("C:\\Users\\a\\AppData\\Local\\tengen-updater")).toBe(
			"C:\\Users\\a\\AppData\\Local",
		);
		expect(resolveEffectiveElectronUpdaterCacheDir("C:\\Users\\a\\AppData\\Local\\tengen-updater")).toBe(
			join("C:\\Users\\a\\AppData\\Local", "tengen-updater"),
		);
		expect(resolveElectronUpdaterBaseCachePath("D:\\TengenData\\updates\\cache")).toBe(
			"D:\\TengenData\\updates\\cache",
		);
		expect(resolveEffectiveElectronUpdaterCacheDir("D:\\TengenData\\updates\\cache")).toBe(
			join("D:\\TengenData\\updates\\cache", "tengen-updater"),
		);
		expect(resolveElectronUpdaterBaseCachePath("/home/a/.tengen/updates/tengen-updater")).toBe(
			"/home/a/.tengen/updates",
		);
	});

	it("attaches a non-null httpExecutor when constructing a configured electron-updater instance", async () => {
		const fakeApp = {
			whenReady: () => Promise.resolve(),
			getVersion: () => "0.1.3",
			getName: () => "Tengen",
			isPackaged: true,
			getAppPath: () => "/app",
			getPath: () => "/user-data",
			quit: () => {},
			relaunch: () => {},
			once: () => {},
		};
		const updater = createConfiguredElectronUpdater({
			electronApp: fakeApp as never,
			targetCacheDir: "/tmp/tengen-data/updates/tengen-updater",
			platform: "win32",
		}) as unknown as {
			httpExecutor: { request?: unknown; download?: unknown } | null;
			app: { baseCachePath: string };
			setFeedURL: (options: { provider: "generic"; url: string }) => void;
			clientPromise: Promise<{ executor?: unknown }> | null;
		};

		expect(updater.app.baseCachePath).toBe("/tmp/tengen-data/updates");
		expect(updater.httpExecutor).not.toBeNull();
		expect(typeof updater.httpExecutor?.request).toBe("function");
		expect(typeof updater.httpExecutor?.download).toBe("function");

		updater.setFeedURL({ provider: "generic", url: "http://127.0.0.1:45678/" });
		const provider = await updater.clientPromise;
		expect(provider?.executor).toBe(updater.httpExecutor);
	});
});
