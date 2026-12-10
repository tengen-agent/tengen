import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
	ResourceAccessPort,
	ResourceDirectoryEntry,
	ResourceFileInfo,
} from "../src/resources/contracts/resource-access.js";
import { computeSkillsFingerprint, loadSkillResources } from "../src/resources/runtime/skill-resource-state.js";
import {
	buildSkillPolicyKey,
	evaluateSkillActivation,
	parseSkillActivationPolicy,
} from "../src/resources/skills/skill-activation-policy.js";

describe("skill activation policy", () => {
	it("evaluates global defaults and per-project overrides across all four quadrants", () => {
		const policy = parseSkillActivationPolicy({
			schemaVersion: 1,
			global: {
				"agents-user:global-off": false,
				"agents-user:global-on": true,
			},
			projects: {
				"/work/app-a": {
					"agents-user:global-off": true,
					"agents-user:global-on": false,
				},
			},
		});

		expect(
			evaluateSkillActivation({
				key: buildSkillPolicyKey("agents-user", "global-off"),
				policy,
				projectKey: "/work/app-a",
			}),
		).toEqual({
			key: "agents-user:global-off",
			globalEnabled: false,
			projectOverride: true,
			effectiveEnabled: true,
		});

		expect(
			evaluateSkillActivation({
				key: buildSkillPolicyKey("agents-user", "global-off"),
				policy,
				projectKey: "/work/app-b",
			}),
		).toEqual({
			key: "agents-user:global-off",
			globalEnabled: false,
			projectOverride: undefined,
			effectiveEnabled: false,
		});

		expect(
			evaluateSkillActivation({
				key: buildSkillPolicyKey("agents-user", "global-on"),
				policy,
				projectKey: "/work/app-a",
			}),
		).toEqual({
			key: "agents-user:global-on",
			globalEnabled: true,
			projectOverride: false,
			effectiveEnabled: false,
		});

		expect(
			evaluateSkillActivation({
				key: buildSkillPolicyKey("managed", "default-disabled"),
				policy,
				projectKey: "/work/app-b",
				defaultEnabled: false,
			}),
		).toEqual({
			key: "managed:default-disabled",
			globalEnabled: false,
			projectOverride: undefined,
			effectiveEnabled: false,
		});
	});

	it("applies global disable with project enable override to ~/.agents/skills, managed and builtin skills", async () => {
		const files = new Map<string, string>([
			["/home/.agents/skills/design/SKILL.md", skillDocument("design")],
			["/home/.agents/skills/git-ops/SKILL.md", skillDocument("git-ops")],
			["/tengen/skills/market-one/SKILL.md", skillDocument("market-one")],
			["/builtin/visualize/SKILL.md", skillDocument("visualize")],
			["/tengen/skills-manifest.json", JSON.stringify({ "market-one": { enabled: false } })],
			[
				"/tengen/skill-policies.json",
				JSON.stringify({
					schemaVersion: 1,
					global: {
						"agents-user:design": false,
						"builtin:visualize": false,
					},
					projects: {
						"/work/app-a": {
							"agents-user:design": true,
							"agents-user:git-ops": false,
							"managed:market-one": true,
						},
					},
				}),
			],
		]);
		const resourceAccess = createMemoryResourceAccess(files);
		const commonOptions = {
			resourceAccess,
			cwd: "/work/app-a",
			agentDir: "/tengen/agent",
			includeDefaults: false,
			includeAgentSkills: true,
			skillPaths: ["/tengen/skills", "/builtin/visualize"],
		};

		const appA = await loadSkillResources(
			commonOptions,
			{
				managedSkillsDir: "/tengen/skills",
				manifestPath: "/tengen/skills-manifest.json",
				policyPath: "/tengen/skill-policies.json",
				projectPolicyKey: "/work/app-a",
				builtinSkillsDir: "/builtin",
			},
			undefined,
		);
		expect(appA.skills.map((skill) => skill.name).sort()).toEqual(["design", "market-one"]);

		const appB = await loadSkillResources(
			{ ...commonOptions, cwd: "/work/app-b" },
			{
				managedSkillsDir: "/tengen/skills",
				manifestPath: "/tengen/skills-manifest.json",
				policyPath: "/tengen/skill-policies.json",
				projectPolicyKey: "/work/app-b",
				builtinSkillsDir: "/builtin",
			},
			undefined,
		);
		expect(appB.skills.map((skill) => skill.name).sort()).toEqual(["git-ops"]);

		const manageable = await loadSkillResources(
			{ ...commonOptions, includeDisabledSkills: true },
			{
				managedSkillsDir: "/tengen/skills",
				manifestPath: "/tengen/skills-manifest.json",
				policyPath: "/tengen/skill-policies.json",
				projectPolicyKey: "/work/app-a",
				builtinSkillsDir: "/builtin",
			},
			undefined,
		);
		expect(manageable.skills.map((skill) => skill.name).sort()).toEqual([
			"design",
			"git-ops",
			"market-one",
			"visualize",
		]);
	});

	it("changes skills fingerprint when skill-policies.json changes", async () => {
		const files = new Map<string, string>([
			["/home/.agents/skills/design/SKILL.md", skillDocument("design")],
			["/tengen/skill-policies.json", JSON.stringify({ schemaVersion: 1, global: {}, projects: {} })],
		]);
		const resourceAccess = createMemoryResourceAccess(files);
		const first = await computeSkillsFingerprint(resourceAccess, [], {
			projectCwd: "/work/app-a",
			includeAgentSkills: true,
			manifestPath: "/tengen/skills-manifest.json",
			policyPath: "/tengen/skill-policies.json",
		});

		files.set(
			"/tengen/skill-policies.json",
			JSON.stringify({
				schemaVersion: 1,
				global: { "agents-user:design": false },
				projects: {},
			}),
		);
		const second = await computeSkillsFingerprint(resourceAccess, [], {
			projectCwd: "/work/app-a",
			includeAgentSkills: true,
			manifestPath: "/tengen/skills-manifest.json",
			policyPath: "/tengen/skill-policies.json",
		});

		expect(second).not.toBe(first);
	});
});

function skillDocument(name: string): string {
	return `---\nname: ${name}\ndescription: ${name} description\n---\nbody\n`;
}

function createMemoryResourceAccess(files: Map<string, string>): ResourceAccessPort {
	const normalize = (value: string): string => path.posix.resolve("/", value);
	const directories = (): Set<string> => {
		const result = new Set(["/"]);
		for (const file of files.keys()) {
			let directory = path.posix.dirname(normalize(file));
			while (!result.has(directory)) {
				result.add(directory);
				directory = path.posix.dirname(directory);
			}
		}
		return result;
	};
	const stat = (resourcePath: string): ResourceFileInfo | undefined => {
		const normalized = normalize(resourcePath);
		const content = files.get(normalized);
		if (content !== undefined) return { kind: "file", modifiedAtMs: content.length, size: content.length };
		return directories().has(normalized) ? { kind: "directory", modifiedAtMs: 1, size: 0 } : undefined;
	};
	return {
		files: {
			async stat(resourcePath, options) {
				options?.signal?.throwIfAborted();
				return stat(resourcePath);
			},
			async readText(resourcePath, options) {
				options?.signal?.throwIfAborted();
				const content = files.get(normalize(resourcePath));
				if (content === undefined) throw new Error(`ENOENT: ${resourcePath}`);
				return content;
			},
			async readDirectory(resourcePath, options) {
				options?.signal?.throwIfAborted();
				const dir = normalize(resourcePath);
				const entries = new Map<string, ResourceDirectoryEntry>();
				for (const file of files.keys()) {
					const normalizedFile = normalize(file);
					const rel = path.posix.relative(dir, normalizedFile);
					if (!rel || rel.startsWith("..")) continue;
					const [segment, ...rest] = rel.split("/");
					entries.set(segment, {
						name: segment,
						kind: rest.length > 0 ? "directory" : "file",
						symbolicLink: false,
					});
				}
				return [...entries.values()];
			},
			async realPath(resourcePath, options) {
				options?.signal?.throwIfAborted();
				return normalize(resourcePath);
			},
		},
		paths: {
			separator: "/",
			homeDirectory: () => "/home",
			resolve: (...segments) => path.posix.resolve(...segments),
			join: (...segments) => path.posix.join(...segments),
			dirname: (value) => path.posix.dirname(value),
			basename: (value) => path.posix.basename(value),
			relative: (from, to) => path.posix.relative(from, to),
			isAbsolute: (value) => path.posix.isAbsolute(value),
		},
	};
}
