import type { ManageableSkillInfo } from "@preload/api";
import { describe, expect, it } from "vitest";
import { countManageableSkills, groupManageableSkills } from "./skill-manage-groups";

function makeSkill(
	partial: Partial<ManageableSkillInfo> & Pick<ManageableSkillInfo, "key" | "name" | "scopeBucket">,
): ManageableSkillInfo {
	return {
		type: "skill",
		source: partial.scopeBucket,
		description: `${partial.name} description`,
		filePath: `/skills/${partial.name}/SKILL.md`,
		globalEnabled: true,
		effectiveEnabled: true,
		overrideProjects: [],
		canToggle: partial.scopeBucket !== "plugin",
		canUninstall: partial.scopeBucket === "managed",
		...partial,
	};
}

describe("skill-manage-groups", () => {
	const sample: ManageableSkillInfo[] = [
		makeSkill({ key: "agents-user:git-operations", name: "git-operations", scopeBucket: "agents-user" }),
		makeSkill({ key: "builtin:visualize", name: "visualize", scopeBucket: "builtin" }),
		makeSkill({ key: "managed:figma-ui", name: "figma-ui", scopeBucket: "managed" }),
		makeSkill({ key: "agents-project:local-flow", name: "local-flow", scopeBucket: "agents-project" }),
		makeSkill({ key: "plugin:demo:internal", name: "internal", scopeBucket: "plugin", canToggle: false }),
	];

	it("counts standalone global/project skills and tracks plugin-bundled skills separately", () => {
		expect(countManageableSkills(sample)).toEqual({
			all: 4,
			global: 3,
			project: 1,
			pluginHidden: 1,
		});
	});

	it("groups skills in predictable section order and excludes plugin-bundled skills", () => {
		const groups = groupManageableSkills(sample, { scopeFilter: "all", keyword: "" });
		expect(groups.map((group) => [group.id, group.items.map((item) => item.name)])).toEqual([
			["project", ["local-flow"]],
			["builtin", ["visualize"]],
			["managed", ["figma-ui"]],
			["agents-user", ["git-operations"]],
		]);
	});

	it("filters by scope and keyword", () => {
		expect(groupManageableSkills(sample, { scopeFilter: "project", keyword: "" }).map((g) => g.id)).toEqual([
			"project",
		]);
		expect(groupManageableSkills(sample, { scopeFilter: "global", keyword: "git" }).map((g) => g.id)).toEqual([
			"agents-user",
		]);
	});
});
