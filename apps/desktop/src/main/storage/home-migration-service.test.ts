import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTengenBootstrapPointer, writeTengenBootstrapPointer } from "@tengen/action-rpc";
import { afterEach, describe, expect, it } from "vitest";
import {
	cleanLegacyItemById,
	dismissLegacyItemById,
	executeColdHomeMigration,
	getStorageLocationOverview,
	preflightHomeMigration,
	updateCacheDirConfig,
} from "./home-migration-service.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tengen-home-migration-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function encodeShard(value: string): string {
	return `--${value.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

describe("home-migration-service", () => {
	it("validates preflight rules for env-override, same/nested/install overlap, non-empty, and existing data", async () => {
		const sandbox = createTempDir();
		const currentHome = join(sandbox, "current-home");
		const installDir = join(sandbox, "install-dir");
		const nonEmpty = join(sandbox, "non-empty");
		const existingHome = join(sandbox, "existing-tengen");
		const validTarget = join(sandbox, "valid-target");
		mkdirSync(currentHome, { recursive: true });
		mkdirSync(installDir, { recursive: true });
		mkdirSync(nonEmpty, { recursive: true });
		mkdirSync(existingHome, { recursive: true });
		writeFileSync(join(nonEmpty, "unrelated.txt"), "hello", "utf8");
		writeFileSync(join(existingHome, "desktop-config.json"), "{}", "utf8");

		const envBlocked = await preflightHomeMigration(validTarget, {
			currentHome,
			installDir,
			env: { TENGEN_HOME: currentHome },
		});
		expect(envBlocked.ok).toBe(false);
		expect(envBlocked.reason).toBe("env-override");

		const same = await preflightHomeMigration(currentHome, { currentHome, installDir, env: {} });
		expect(same.reason).toBe("same-path");

		const nested = await preflightHomeMigration(join(currentHome, "sub"), { currentHome, installDir, env: {} });
		expect(nested.reason).toBe("nested-path");

		const overlapsInstall = await preflightHomeMigration(join(installDir, "data"), {
			currentHome,
			installDir,
			env: {},
		});
		expect(overlapsInstall.reason).toBe("overlaps-install-dir");

		const notEmpty = await preflightHomeMigration(nonEmpty, { currentHome, installDir, env: {} });
		expect(notEmpty.reason).toBe("target-not-empty");

		const existing = await preflightHomeMigration(existingHome, { currentHome, installDir, env: {} });
		expect(existing.ok).toBe(true);
		expect(existing.hasExistingTengenData).toBe(true);

		const ok = await preflightHomeMigration(validTarget, { currentHome, installDir, env: {} });
		expect(ok.ok).toBe(true);
		expect(ok.hasExistingTengenData).toBe(false);
	});

	it("migrates data cold, skips caches, upgrades legacy absolute paths, leaves source intact, and registers optional cleanup", async () => {
		const sandbox = createTempDir();
		const bootstrapDir = join(sandbox, "bootstrap");
		const fromHome = join(sandbox, "old-home");
		const toHome = join(sandbox, "new-home");
		const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir } };

		// Seed realistic legacy TENGEN_HOME
		const managedProject = join(fromHome, "workspace", "demo-app");
		const managedSession = join(fromHome, "conversation", ".tengen", "sessions", "s1.jsonl");
		const legacyShardDir = join(fromHome, "agent", "sessions", encodeShard(managedProject));

		mkdirSync(join(fromHome, "desktop-app"), { recursive: true });
		mkdirSync(join(fromHome, "conversation", ".tengen", "sessions"), { recursive: true });
		mkdirSync(join(fromHome, "agent"), { recursive: true });
		mkdirSync(legacyShardDir, { recursive: true });
		mkdirSync(join(managedProject, ".venv"), { recursive: true });
		mkdirSync(join(fromHome, "cache"), { recursive: true });
		mkdirSync(join(fromHome, "runtimes", ".npm-cache"), { recursive: true });

		writeFileSync(join(fromHome, "cache", "temp.bin"), "cache-bytes", "utf8");
		writeFileSync(join(fromHome, "runtimes", ".npm-cache", "pkg.tgz"), "npm-cache", "utf8");
		writeFileSync(join(managedProject, ".venv", "pyvenv.cfg"), "home = C:\\Python311", "utf8");

		writeFileSync(
			join(fromHome, "desktop-config.json"),
			JSON.stringify({
				workspacePath: join(fromHome, "workspace"),
				projects: [{ path: managedProject }, { path: "E:\\External\\repo" }],
			}),
			"utf8",
		);
		writeFileSync(
			join(fromHome, "spaces.v1.json"),
			JSON.stringify({
				schemaVersion: 1,
				revision: 1,
				data: {
					spaces: [{ id: "w", name: "W", icon: { kind: "lucide", value: "folder" } }],
					projects: { [managedProject]: "w" },
					conversations: { [managedSession]: "w" },
				},
				importedSources: [],
			}),
			"utf8",
		);
		writeFileSync(
			join(fromHome, "desktop-app", "session-pins.json"),
			JSON.stringify({ schemaVersion: 1, pins: [{ path: managedSession, pinnedAt: 10 }] }),
			"utf8",
		);
		writeFileSync(
			managedSession,
			`${JSON.stringify({ type: "session", cwd: join(fromHome, "conversation", "sub-1") })}\n{"type":"msg"}\n`,
			"utf8",
		);
		writeFileSync(
			join(legacyShardDir, "project-session.jsonl"),
			`${JSON.stringify({ recordType: "conversation.header", cwd: managedProject })}\n`,
			"utf8",
		);
		writeFileSync(
			join(fromHome, "agent", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					localTool: { command: join(fromHome, "tools", "custom-mcp.exe") },
				},
			}),
			"utf8",
		);

		const report = await executeColdHomeMigration(
			{
				schemaVersion: 1,
				fromHome,
				toHome,
				mode: "copy-and-switch",
				updateDirsFollowHome: true,
				createdAt: "2026-12-11T10:00:00.000Z",
			},
			{ bootstrapOptions },
		);

		expect(report.status).toBe("success");
		// Rebuildable caches skipped
		expect(existsSync(join(toHome, "cache"))).toBe(false);
		expect(existsSync(join(toHome, "runtimes", ".npm-cache"))).toBe(false);

		// Portable rewrites verified
		const migratedConfig = JSON.parse(readFileSync(join(toHome, "desktop-config.json"), "utf8")) as {
			workspacePath?: string;
			projects: Array<{ path: string }>;
		};
		expect(migratedConfig.workspacePath).toBeUndefined();
		expect(migratedConfig.projects[0]?.path).toBe("$TENGEN_HOME/workspace/demo-app");
		expect(migratedConfig.projects[1]?.path).toBe("E:\\External\\repo");

		expect(readFileSync(join(toHome, "spaces.v1.json"), "utf8")).toContain("$TENGEN_HOME/workspace/demo-app");
		expect(readFileSync(join(toHome, "desktop-app", "session-pins.json"), "utf8")).toContain(
			"$TENGEN_HOME/conversation/.tengen/sessions/s1.jsonl",
		);
		expect(readFileSync(join(toHome, "conversation", ".tengen", "sessions", "s1.jsonl"), "utf8")).toContain(
			"$TENGEN_HOME/conversation/sub-1",
		);

		// Legacy shard renamed to portable shard name
		const expectedPortableShard = join(toHome, "agent", "sessions", "--$TENGEN_HOME-workspace-demo-app--");
		expect(existsSync(join(expectedPortableShard, "project-session.jsonl"))).toBe(true);

		// Warnings detected
		expect(report.pythonVenvWarnings).toContain("workspace/demo-app/.venv");
		expect(report.mcpConfigWarnings).toContain("localTool");

		// Source directory MUST NOT be deleted automatically
		expect(existsSync(join(fromHome, "desktop-config.json"))).toBe(true);

		// Pointer switched and old home registered for optional cleanup in Settings
		const pointer = readTengenBootstrapPointer(bootstrapOptions);
		expect(pointer?.tengenHome).toBe(toHome);
		expect(pointer?.updateCacheDir).toBe(join(toHome, "updates", "cache"));
		const overview = getStorageLocationOverview({
			tengenHome: toHome,
			userDataDir: join(toHome, "electron-user-data"),
			bootstrapOptions,
		});
		const legacyHomeEntry = overview.legacyCleanupItems.find((item) => item.kind === "tengen-home");
		expect(legacyHomeEntry?.path).toBe(fromHome);
		expect(legacyHomeEntry && legacyHomeEntry.bytes > 0).toBe(true);

		// Optional cleanup in Settings deletes old home cleanly
		const cleanResult = await cleanLegacyItemById(legacyHomeEntry!.id, {
			activeHome: toHome,
			activeUserDataDir: join(toHome, "electron-user-data"),
			activeUpdateCacheDir: join(toHome, "updates", "cache"),
			bootstrapOptions,
		});
		expect(cleanResult.ok).toBe(true);
		expect(cleanResult.freedBytes).toBeGreaterThan(0);
		expect(existsSync(fromHome)).toBe(false);
	});

	it("preserves home-pointer.json when cleaning legacy userData in overlapping %APPDATA%\\Tengen and blocks active path deletion", async () => {
		const sandbox = createTempDir();
		const overlappingDir = join(sandbox, "Roaming", "Tengen");
		const activeHome = join(sandbox, "D-TengenData");
		mkdirSync(join(overlappingDir, "Cache"), { recursive: true });
		mkdirSync(activeHome, { recursive: true });
		writeFileSync(join(overlappingDir, "Cache", "blob"), "old-cache-data", "utf8");
		writeFileSync(join(overlappingDir, "Local State"), "old-local-state", "utf8");

		const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: overlappingDir } };
		writeTengenBootstrapPointer(
			{
				tengenHome: activeHome,
				legacyCleanupItems: [
					{
						id: "legacy-ud",
						kind: "legacy-user-data",
						path: overlappingDir,
						migratedAt: "2026-12-11T10:00:00.000Z",
						preserveBootstrapFiles: true,
					},
					{
						id: "dangerous-active",
						kind: "tengen-home",
						path: activeHome,
						migratedAt: "2026-12-11T10:00:00.000Z",
					},
				],
			},
			bootstrapOptions,
		);

		// Safety guardrail 1: refuse deleting active home even if somehow in cleanup list
		const blocked = await cleanLegacyItemById("dangerous-active", {
			activeHome,
			activeUserDataDir: join(activeHome, "electron-user-data"),
			activeUpdateCacheDir: join(activeHome, "updates", "cache"),
			bootstrapOptions,
		});
		expect(blocked.ok).toBe(false);
		expect(existsSync(activeHome)).toBe(true);

		// Safety guardrail 2: preserve home-pointer.json while deleting old Chromium data
		const cleaned = await cleanLegacyItemById("legacy-ud", {
			activeHome,
			activeUserDataDir: join(activeHome, "electron-user-data"),
			activeUpdateCacheDir: join(activeHome, "updates", "cache"),
			bootstrapOptions,
		});
		expect(cleaned.ok).toBe(true);
		expect(existsSync(join(overlappingDir, "Cache"))).toBe(false);
		expect(existsSync(join(overlappingDir, "Local State"))).toBe(false);
		expect(existsSync(join(overlappingDir, "home-pointer.json"))).toBe(true);

		// Dismiss removes remaining record without touching disk
		dismissLegacyItemById("dangerous-active", bootstrapOptions);
		expect(readTengenBootstrapPointer(bootstrapOptions)?.legacyCleanupItems).toBeUndefined();
	});

	it("updates custom update cache dir and registers previous non-empty cache dir for optional cleanup", () => {
		const sandbox = createTempDir();
		const bootstrapDir = join(sandbox, "bootstrap");
		const home = join(sandbox, "tengen-home");
		const oldCache = join(sandbox, "old-update-cache");
		const newCache = join(sandbox, "new-update-cache");
		mkdirSync(oldCache, { recursive: true });
		writeFileSync(join(oldCache, "installer.exe"), "binary", "utf8");

		const bootstrapOptions = { env: { TENGEN_BOOTSTRAP_CONFIG_DIR: bootstrapDir } };
		writeTengenBootstrapPointer(
			{ tengenHome: home, updateDirsFollowHome: false, updateCacheDir: oldCache },
			bootstrapOptions,
		);

		updateCacheDirConfig({ followHome: false, customDir: newCache }, { tengenHome: home, bootstrapOptions });

		const pointer = readTengenBootstrapPointer(bootstrapOptions);
		expect(pointer?.updateCacheDir).toBe(newCache);
		expect(pointer?.updateDirsFollowHome).toBe(false);
		expect(pointer?.legacyCleanupItems?.some((item) => item.kind === "update-cache" && item.path === oldCache)).toBe(
			true,
		);
	});
});
