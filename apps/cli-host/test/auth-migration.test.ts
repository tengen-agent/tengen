import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_AGENT_DIR } from "@tengen/coding-agent/config";
import { AuthStorage } from "@tengen/coding-agent/host-services";
import { NodeTransactionalTextStorage, nodeConfigurationValueResolver } from "@tengen/runtime-node/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { migrateAuthToAuthJson, runMigrations } from "../src/startup-migrations.js";

describe("auth credential migration", () => {
	let agentDir: string;
	let originalAgentDir: string | undefined;

	beforeEach(() => {
		agentDir = join(tmpdir(), `coding-agent-auth-migration-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(agentDir, { recursive: true });
		originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
	});

	afterEach(() => {
		if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = originalAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});

	test("migrates legacy OAuth and API-key credentials into the validated auth document", () => {
		writeFileSync(
			join(agentDir, "oauth.json"),
			JSON.stringify({
				legacyOauth: {
					refresh: "legacy-refresh",
					access: "legacy-access",
					expires: Date.now() + 60_000,
					projectId: "legacy-project",
				},
			}),
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", apiKeys: { legacyApi: "legacy-key" } }),
		);

		expect(migrateAuthToAuthJson()).toEqual(["legacyOauth", "legacyApi"]);

		const storage = AuthStorage.fromStorage(new NodeTransactionalTextStorage(join(agentDir, "auth.json")), {
			configurationValueResolver: nodeConfigurationValueResolver,
		});
		expect(storage.get("legacyOauth")).toMatchObject({
			type: "oauth",
			projectId: "legacy-project",
		});
		expect(storage.get("legacyApi")).toEqual({ type: "api_key", key: "legacy-key" });
		expect(storage.drainErrors()).toEqual([]);
		expect(existsSync(join(agentDir, "oauth.json.migrated"))).toBe(true);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"))).toEqual({ theme: "dark" });
	});

	test.each([
		[{ transport: "sse" }, "sse"],
		[{ transport: "auto" }, "prefer-websocket"],
		[{ transport: "websocket" }, "prefer-websocket"],
		[{ websockets: true }, "prefer-websocket"],
	] as const)("moves the raw preference %j to existing editable endpoints only", (legacy, preference) => {
		const settings = join(agentDir, "settings.json");
		const models = join(agentDir, "models.json");
		const base = { api: "openai-responses", credentialRef: "opaque", baseUrl: "https://gateway.test" };
		const providers = {
			plain: base,
			preset: { ...base, source: "template" },
			managed: { ...base, source: "magpie" },
			explicit: { ...base, transportPreference: preference === "sse" ? "prefer-websocket" : "sse" },
			other: { ...base, api: "azure-openai-responses" },
		};
		writeFileSync(settings, JSON.stringify({ theme: "dark", ...legacy }));
		writeFileSync(models, JSON.stringify({ providers }));
		runMigrations({ cwd: agentDir, agentDir });
		expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ theme: "dark" });
		expect(JSON.parse(readFileSync(models, "utf8"))).toEqual({
			providers: {
				...providers,
				plain: { ...base, transportPreference: preference },
				preset: { ...providers.preset, transportPreference: preference },
			},
		});
		const reset = JSON.stringify({ providers });
		writeFileSync(models, reset);
		runMigrations({ cwd: agentDir, agentDir });
		expect(readFileSync(models, "utf8")).toBe(reset);
	});

	test("leaves both documents untouched when the model configuration is corrupt", () => {
		const settings = join(agentDir, "settings.json");
		const models = join(agentDir, "models.json");
		const original = JSON.stringify({ transport: "auto" });
		writeFileSync(settings, original);
		writeFileSync(models, "broken-secret");
		const warning = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			runMigrations({ cwd: agentDir, agentDir });
			expect(warning.mock.calls.flat().join(" ")).toContain("could not migrate");
			expect(JSON.stringify(warning.mock.calls)).not.toContain("broken-secret");
			expect(readFileSync(models, "utf8")).toBe("broken-secret");
			expect(readFileSync(settings, "utf8")).toBe(original);
		} finally {
			warning.mockRestore();
		}
	});

	test("uses the host-owned agent directory instead of the process default", () => {
		const explicitAgentDir = join(agentDir, "explicit-host-state");
		const workspace = join(agentDir, "workspace");
		mkdirSync(explicitAgentDir, { recursive: true });
		mkdirSync(workspace, { recursive: true });
		writeFileSync(
			join(explicitAgentDir, "oauth.json"),
			JSON.stringify({
				explicit: {
					refresh: "refresh-token",
					access: "access-token",
					expires: Date.now() + 60_000,
				},
			}),
		);

		const result = runMigrations({ cwd: workspace, agentDir: explicitAgentDir });

		expect(result.migratedAuthProviders).toEqual(["explicit"]);
		expect(existsSync(join(explicitAgentDir, "auth.json"))).toBe(true);
		expect(existsSync(join(agentDir, "auth.json"))).toBe(false);
	});
});
