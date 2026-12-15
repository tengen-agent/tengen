import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { IpcRenderer, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentsApi } from "../../preload/apis/subagents.js";
import { SUBAGENT_SETTINGS_CHANNELS } from "../../shared/subagents-ipc.js";
import { readSubagentCatalog } from "../subagents/catalog.js";
import { registerSubagentsIpc } from "./subagents.js";

const fixture = vi.hoisted(() => ({
	handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
	pluginsChanged: new Set<() => void>(),
	enabled: true,
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
			fixture.handlers.set(name, handler),
		removeHandler: (name: string) => fixture.handlers.delete(name),
	},
}));
vi.mock("../plugins/plugin-catalog.js", () => ({
	listPlugins: () => [
		{
			id: "quality",
			enabled: fixture.enabled,
			agent: {
				subagents: [
					{
						id: "audit",
						label: "Audit",
						description: "Check code",
						instructions: "Inspect only",
						tools: ["read"],
					},
				],
				agents: [{ id: "private-team" }],
			},
		},
		{ id: "disabled", enabled: false, agent: { subagents: [{ id: "skipped" }] } },
	],
	onPluginsChanged: (listener: () => void) => {
		fixture.pluginsChanged.add(listener);
		return () => fixture.pluginsChanged.delete(listener);
	},
	pluginAgentContributionService: {
		buildRuntimeConfig: () => ({
			mcpServerContributions: [{ runtimeName: "plugin-quality-check", config: { url: "private-url" } }],
		}),
	},
}));
vi.mock("../skills/skill-service.js", () => ({
	getDesktopSkillService: () => ({
		list: async () => [
			{ name: "available", source: "custom", description: "private-description" },
			{ name: "internal", source: "plugin" },
		],
	}),
}));
vi.mock("../mcp/mcp-reference-catalog.js", () => ({
	createSessionMcpConfigSource: (dir: string) => dir,
	loadBuiltinMcpServers: () => ({}),
	listReferenceableMcpServers: ({ source }: { source: string }) => [
		{
			name: source === process.env.TENGEN_CODING_AGENT_DIR ? "docs" : "wrong-scope",
			config: { headers: { auth: "private-key" } },
		},
		{ name: "disabled", disabled: true },
	],
}));

let directory: string;
let teardown: () => void;
const bus = new EventEmitter();
const owner = {
	mainFrame: {},
	isDestroyed: () => false,
	send: (channel: string, value: unknown) => bus.emit(channel, {}, value),
};
const api = createSubagentsApi(
	Object.assign(bus, {
		invoke: async (channel: string, ...args: unknown[]) => {
			const handler = fixture.handlers.get(channel);
			if (!handler) throw new Error(`Unregistered channel: ${channel}`);
			return handler({ sender: owner, senderFrame: owner.mainFrame }, ...args);
		},
	}) as unknown as IpcRenderer,
).subagents;

beforeEach(async () => {
	directory = await mkdtemp(join(process.cwd(), ".subagent-ipc-"));
	vi.stubEnv("TENGEN_CODING_AGENT_DIR", directory);
	fixture.enabled = true;
	teardown = registerSubagentsIpc(owner as unknown as WebContents);
});

afterEach(async () => {
	teardown();
	bus.removeAllListeners();
	vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});

describe("desktop subagent settings bridge", () => {
	it("loads only names and raw roles, saves an override, then refreshes after plugin deactivation", async () => {
		const revisions: number[] = [];
		const unsubscribe = api.onChanged((revision) => revisions.push(revision));
		const initial = await api.read();
		expect(initial.builtins.map((role) => role.id)).toEqual([
			"explorer",
			"reviewer",
			"implementer",
			"tester",
			"ui-designer",
		]);
		expect(initial.plugins).toMatchObject([
			{ id: "plugin:quality:audit", enabled: false, tools: { names: ["read"] } },
		]);
		expect(initial.skills).toEqual(["available"]);
		expect(initial.mcp).toEqual(["docs", "plugin-quality-check"]);
		expect(initial.tools).toContain("read");
		expect(initial.tools).not.toContain("subagent_master");
		expect(JSON.stringify(initial)).not.toContain("private-");
		const saved = await api.save(0, { ...initial.settings, overrides: { reviewer: { enabled: false } } });
		expect(readSubagentCatalog("").settings).toEqual(saved);
		expect(readSubagentCatalog(join(directory, "other")).settings.revision).toBe(0);
		const reopened = await api.read();
		expect(reopened.settings.overrides.reviewer?.enabled).toBe(false);
		expect(reopened.builtins.find((role) => role.id === "reviewer")?.enabled).toBe(true);
		await expect(api.save(0, initial.settings)).rejects.toThrow("SUBAGENT_CONFIG_CONFLICT");
		expect(revisions).toEqual([1]);
		fixture.enabled = false;
		for (const listener of fixture.pluginsChanged) listener();
		expect((await api.read()).plugins).toEqual([]);
		expect(revisions).toEqual([1, 1]);
		owner.send(SUBAGENT_SETTINGS_CHANNELS.CHANGED, "invalid");
		unsubscribe();
		await api.save(1, saved);
		expect(revisions).toEqual([1, 1]);
	});

	it("rejects other windows and subframes and releases both handlers and the plugin listener", async () => {
		const read = fixture.handlers.get(SUBAGENT_SETTINGS_CHANNELS.READ)!;
		expect(() => read({ sender: owner, senderFrame: {} })).toThrow("SUBAGENT_ACCESS_DENIED");
		const save = fixture.handlers.get(SUBAGENT_SETTINGS_CHANNELS.SAVE)!;
		await expect(save({ sender: {}, senderFrame: owner.mainFrame }, 0, {})).rejects.toThrow("SUBAGENT_ACCESS_DENIED");
		await expect(save({ sender: owner, senderFrame: owner.mainFrame }, -1, {})).rejects.toThrow(
			"SUBAGENT_CONFIG_INVALID",
		);
		teardown();
		expect(fixture.handlers.size).toBe(0);
		expect(fixture.pluginsChanged.size).toBe(0);
	});
});
