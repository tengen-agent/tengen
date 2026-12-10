import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	clearProjectSkillPolicyOverride,
	listSkillPolicyProjectOverrides,
	normalizeSkillPolicyProjectKey,
	readSkillActivationPolicy,
	setGlobalSkillPolicyEnabled,
	setProjectSkillPolicyOverride,
} from "./skill-policy-store.js";

describe("skill-policy-store", () => {
	const dirs: string[] = [];

	afterEach(async () => {
		await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	async function createPolicyPath(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "tengen-skill-policy-"));
		dirs.push(dir);
		return join(dir, "skill-policies.json");
	}

	it("normalizes local paths, default conversation sub-cwds and ssh project uris", () => {
		const defaultCwd = "D:\\Users\\me\\.tengen\\conversation";
		expect(
			normalizeSkillPolicyProjectKey("D:\\Users\\me\\.tengen\\conversation\\sess-123", {
				defaultConversationCwd: defaultCwd,
				platform: "win32",
			}),
		).toBe(
			normalizeSkillPolicyProjectKey(defaultCwd, {
				defaultConversationCwd: defaultCwd,
				platform: "win32",
			}),
		);

		expect(
			normalizeSkillPolicyProjectKey("ssh://box-1/srv/app/", {
				defaultConversationCwd: defaultCwd,
			}),
		).toBe(
			normalizeSkillPolicyProjectKey("ssh://box-1/srv//app", {
				defaultConversationCwd: defaultCwd,
			}),
		);
	});

	it("persists global toggles and per-project overrides including global-disabled + project-enabled", async () => {
		const policyPath = await createPolicyPath();
		const projectA = join(tmpdir(), "project-a");
		const projectB = join(tmpdir(), "project-b");

		setGlobalSkillPolicyEnabled("agents-user:design-taste-frontend", false, policyPath);
		setProjectSkillPolicyOverride(projectA, "agents-user:design-taste-frontend", true, { policyPath });
		setProjectSkillPolicyOverride(projectB, "agents-user:git-operations", false, { policyPath });

		const loaded = readSkillActivationPolicy(policyPath);
		expect(loaded.global["agents-user:design-taste-frontend"]).toBe(false);
		expect(listSkillPolicyProjectOverrides(loaded, "agents-user:design-taste-frontend")).toEqual([
			{ projectKey: normalizeSkillPolicyProjectKey(projectA), enabled: true },
		]);

		const afterClear = clearProjectSkillPolicyOverride(projectA, "agents-user:design-taste-frontend", { policyPath });
		expect(listSkillPolicyProjectOverrides(afterClear, "agents-user:design-taste-frontend")).toEqual([]);
		expect(afterClear.projects[normalizeSkillPolicyProjectKey(projectA)]).toBeUndefined();
	});
});
