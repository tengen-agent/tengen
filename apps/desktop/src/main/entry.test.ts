import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = {
	appReady: false,
	exitCodes: [] as number[],
	setPathCalls: [] as Array<{ name: string; path: string; beforeReady: boolean }>,
	registeredSchemesCalls: [] as Array<{ schemes: unknown[]; beforeReady: boolean }>,
	commandLineSwitches: [] as Array<{ name: string; value?: string; beforeReady: boolean }>,
	switches: new Map<string, string>(),
	mainImported: false,
	coldMigrationRan: false,
	pendingMigration: null as unknown,
	tengenHome: "",
	isPackaged: true,
	legacyUserDataDir: "",
};

function resetState(root: string): void {
	state.appReady = false;
	state.exitCodes = [];
	state.setPathCalls = [];
	state.registeredSchemesCalls = [];
	state.commandLineSwitches = [];
	state.switches.clear();
	state.mainImported = false;
	state.coldMigrationRan = false;
	state.pendingMigration = null;
	state.tengenHome = join(root, "tengen-home");
	state.isPackaged = true;
	state.legacyUserDataDir = join(root, "legacy-user-data");
	mkdirSync(state.tengenHome, { recursive: true });
	mkdirSync(state.legacyUserDataDir, { recursive: true });
}

vi.mock("electron", () => ({
	app: {
		get isPackaged() {
			return state.isPackaged;
		},
		getPath(name: string) {
			if (name === "userData") return state.legacyUserDataDir;
			return state.legacyUserDataDir;
		},
		setPath(name: string, value: string) {
			state.setPathCalls.push({ name, path: value, beforeReady: !state.appReady });
		},
		exit(code = 0) {
			state.exitCodes.push(code);
		},
		commandLine: {
			appendSwitch(name: string, value?: string) {
				state.switches.set(name, value ?? "");
				state.commandLineSwitches.push({ name, value, beforeReady: !state.appReady });
			},
			hasSwitch(name: string) {
				return state.switches.has(name);
			},
			getSwitchValue(name: string) {
				return state.switches.get(name) ?? "";
			},
		},
	},
	protocol: {
		registerSchemesAsPrivileged(schemes: unknown[]) {
			if (state.appReady) {
				throw new Error("protocol.registerSchemesAsPrivileged should be called before app is ready");
			}
			state.registeredSchemesCalls.push({ schemes, beforeReady: true });
		},
	},
}));

vi.mock("@tengen/action-rpc", () => ({
	TENGEN_HOME_ENV: "TENGEN_HOME",
	BOOTSTRAP_PROTECTED_FILES: ["home-pointer.json", "pending-migration.json"],
	getTengenHomePath: () => {
		// Simulate Electron emitting app `ready` as soon as entry.ts yields at its first await.
		queueMicrotask(() => {
			state.appReady = true;
		});
		return state.tengenHome;
	},
	readPendingHomeMigration: () => state.pendingMigration,
	readTengenBootstrapPointer: () => null,
	writeTengenBootstrapPointer: () => undefined,
}));

vi.mock("./bootstrap/cold-migration-runner.js", () => ({
	runPendingColdMigrationIfNeeded: async () => {
		if (!state.pendingMigration) return false;
		state.coldMigrationRan = true;
		return true;
	},
	runPendingColdMigration: async () => {
		state.coldMigrationRan = true;
	},
}));

vi.mock("./main.js", async () => {
	// Real Electron fires `ready` while top-level async dynamic imports settle.
	state.appReady = true;
	state.mainImported = true;
	const { protocol } = await import("electron");
	const { registerDesktopPrivilegedSchemes } = await import("./bootstrap/privileged-schemes.js").catch(() => ({
		registerDesktopPrivilegedSchemes: undefined,
	}));
	if (registerDesktopPrivilegedSchemes) {
		registerDesktopPrivilegedSchemes(protocol);
	} else {
		// Reproduces the legacy v0.1.1 behavior where main.ts called
		// protocol.registerSchemesAsPrivileged directly after async import.
		protocol.registerSchemesAsPrivileged([{ scheme: "tengen-asset" }]);
	}
	return {};
});

describe("desktop main entry pre-ready bootstrap order", () => {
	let tempRoot: string;
	const originalEnvHome = process.env.TENGEN_HOME;

	beforeEach(() => {
		vi.resetModules();
		tempRoot = mkdtempSync(join(tmpdir(), "tengen-entry-test-"));
		resetState(tempRoot);
	});

	afterEach(() => {
		if (originalEnvHome === undefined) delete process.env.TENGEN_HOME;
		else process.env.TENGEN_HOME = originalEnvHome;
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("registers privileged schemes, redirects userData, and sets switches synchronously before app becomes ready", async () => {
		writeFileSync(join(state.tengenHome, "desktop-app-marker.txt"), "ok", "utf8");

		await import("./entry.js");
		// Wait for the floating bootstrap promise in entry.ts to settle.
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(state.exitCodes).toEqual([]);
		expect(state.mainImported).toBe(true);
		expect(state.registeredSchemesCalls).toHaveLength(1);
		expect(state.registeredSchemesCalls[0]?.beforeReady).toBe(true);
		expect(state.setPathCalls).toEqual([
			{
				name: "userData",
				path: join(state.tengenHome, "electron-user-data"),
				beforeReady: true,
			},
		]);
		expect(state.commandLineSwitches.some((s) => s.name === "js-flags" && s.beforeReady)).toBe(true);
		expect(state.commandLineSwitches.some((s) => s.name === "disable-quic" && s.beforeReady)).toBe(true);
	});

	it.each([
		[{ modelHttp3: true }, true],
		[{ chromiumHttp3: true }, true],
		[{ modelHttp3: true, chromiumHttp3: false }, false],
		[{ modelHttp3: true, chromiumHttp3: "invalid" }, false],
	] as const)("reads the real desktop preference %j before ready", async (config, enabled) => {
		writeFileSync(join(state.tengenHome, "desktop-config.json"), JSON.stringify(config));
		await import("./entry.js");
		expect(state.switches.has("disable-quic")).toBe(!enabled);
	});

	it("disables QUIC for the RPC process regardless of browser preference", async () => {
		writeFileSync(join(state.tengenHome, "desktop-config.json"), JSON.stringify({ chromiumHttp3: true }));
		const argv = process.argv;
		try {
			process.argv = [...argv, "--agent-rpc"];
			await import("./entry.js");
			expect(state.commandLineSwitches).toContainEqual(
				expect.objectContaining({ name: "disable-quic", beforeReady: true }),
			);
		} finally {
			process.argv = argv;
		}
	});

	it("handles pending cold migration without registering desktop schemes or importing main.ts", async () => {
		state.pendingMigration = {
			schemaVersion: 1,
			sourceHome: state.tengenHome,
			targetHome: join(tempRoot, "target-home"),
		};

		await import("./entry.js");
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(state.exitCodes).toEqual([]);
		expect(state.coldMigrationRan).toBe(true);
		expect(state.mainImported).toBe(false);
		expect(state.registeredSchemesCalls).toHaveLength(0);
		expect(state.setPathCalls).toHaveLength(1);
		expect(state.setPathCalls[0]?.beforeReady).toBe(true);
		expect(state.setPathCalls[0]?.path).toContain("tengen-cold-migration-");
	});
});
