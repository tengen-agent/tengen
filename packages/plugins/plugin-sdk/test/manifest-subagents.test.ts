import { describe, expect, it } from "vitest";
import { parsePluginManifest } from "../src/manifest.js";

const plugin = {
	id: "quality",
	name: "Quality",
	version: "1.0.0",
	pluginApiVersion: "^2.18.0",
	entry: "dist/mf-manifest.json",
	moduleFederation: { remoteName: "quality", expose: "./plugin" },
};
const reviewer = {
	id: "reviewer",
	label: "Review",
	description: "Review a change.",
	instructions: "Cite concrete defects.",
	tools: ["read", "glob", "grep"],
};

function parse(subagents: unknown) {
	return parsePluginManifest({ ...plugin, agent: { subagents } });
}

describe("plugin manifest subagents", () => {
	it("keeps explicit empty tools and trims prompts without changing the source", () => {
		const role = { ...reviewer, label: " Review ", instructions: "  Check A.\nCheck B.  ", tools: [] };
		const manifest = parse([role]);
		expect(manifest.agent?.subagents).toEqual([{ ...role, label: "Review", instructions: "Check A.\nCheck B." }]);
		expect(role.label).toBe(" Review ");
		expect(manifest.agent?.agents).toBeUndefined();
		expect(manifest.agent?.teams).toBeUndefined();
	});

	it("does not turn legacy team agents into subagents or conflate identical local names", () => {
		const agent = {
			agents: [{ id: "reviewer", name: "Team reviewer" }],
			teams: [{ id: "team", name: "Team", members: [{ agent: "reviewer", responsibility: "Lead" }] }],
		};
		const legacy = parsePluginManifest({ ...plugin, pluginApiVersion: "^2.0.0", agent });
		expect(legacy.agent?.subagents).toBeUndefined();
		const mixed = parsePluginManifest({ ...plugin, agent: { ...agent, subagents: [reviewer] } });
		expect(mixed.agent?.agents).toEqual(legacy.agent?.agents);
		expect(mixed.agent?.teams).toEqual(legacy.agent?.teams);
		expect(mixed.agent?.subagents).toEqual([reviewer]);
	});

	it.each([
		{ id: "plugin:other:reviewer" },
		{ id: "../reviewer" },
		{ label: " " },
		{ description: "\n" },
		{ instructions: "" },
		{ instructions: "a".repeat(32_001) },
		{ tools: undefined },
		{ tools: ["read", "read"] },
		{ tools: ["subagent_master"] },
		{ tools: ["spawn_agent"] },
		{ tools: ["team_delegate_task"] },
		{ tools: ["report_to_parent"] },
		{ tools: ["*"] },
		{ instructionsPath: "./agent.md" },
		{ model: "provider/model" },
	])("rejects malformed fields or authority outside the declaration (#%#)", (change) => {
		expect(() => parse([{ ...reviewer, ...change }])).toThrow(/agent\.subagents/);
	});

	it("rejects ambiguous local ids even when the two definitions differ", () => {
		expect(() => parse([reviewer, { ...reviewer, label: "Review again" }])).toThrow(/duplicate.*reviewer/i);
	});
});
