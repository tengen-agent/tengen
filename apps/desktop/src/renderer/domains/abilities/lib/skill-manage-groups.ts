import type { ManageableSkillInfo, ManageableSkillScope } from "@preload/api";
import { getSkillDisplayDescription, getSkillDisplayName } from "@tengen-agent/capability-sdk";

export type SkillManageScopeFilter = "all" | "global" | "project";

export type SkillManageGroupId = "project" | "builtin" | "managed" | "agents-user" | "user";

export interface SkillManageGroup {
	readonly id: SkillManageGroupId;
	readonly items: ManageableSkillInfo[];
}

export interface SkillManageCounts {
	readonly all: number;
	readonly global: number;
	readonly project: number;
	readonly pluginHidden: number;
}

export function isProjectScopedSkill(scopeBucket: ManageableSkillScope): boolean {
	return scopeBucket === "project" || scopeBucket === "agents-project";
}

export function isGlobalScopedSkill(scopeBucket: ManageableSkillScope): boolean {
	return (
		scopeBucket === "builtin" || scopeBucket === "managed" || scopeBucket === "agents-user" || scopeBucket === "user"
	);
}

/**
 * 技能管理页只独立展示可直接开关的技能（插件附带技能遵循 ADR-0049 随所属插件整体启停）。
 */
export function splitManageableSkills(skills: readonly ManageableSkillInfo[]): {
	readonly standalone: ManageableSkillInfo[];
	readonly pluginBundled: ManageableSkillInfo[];
} {
	const standalone: ManageableSkillInfo[] = [];
	const pluginBundled: ManageableSkillInfo[] = [];
	for (const skill of skills) {
		if (skill.scopeBucket === "plugin") pluginBundled.push(skill);
		else standalone.push(skill);
	}
	return { standalone, pluginBundled };
}

export function countManageableSkills(skills: readonly ManageableSkillInfo[]): SkillManageCounts {
	const { standalone, pluginBundled } = splitManageableSkills(skills);
	let global = 0;
	let project = 0;
	for (const skill of standalone) {
		if (isProjectScopedSkill(skill.scopeBucket)) project += 1;
		else if (isGlobalScopedSkill(skill.scopeBucket)) global += 1;
	}
	return {
		all: standalone.length,
		global,
		project,
		pluginHidden: pluginBundled.length,
	};
}

function matchesKeyword(skill: ManageableSkillInfo, keyword: string): boolean {
	if (!keyword) return true;
	const needle = keyword.toLowerCase();
	const displayName = getSkillDisplayName(skill).toLowerCase();
	const description = getSkillDisplayDescription(skill).toLowerCase();
	return (
		skill.name.toLowerCase().includes(needle) ||
		displayName.includes(needle) ||
		description.includes(needle) ||
		skill.filePath.toLowerCase().includes(needle)
	);
}

function groupBucketForSkill(scopeBucket: ManageableSkillScope): SkillManageGroupId {
	switch (scopeBucket) {
		case "project":
		case "agents-project":
			return "project";
		case "builtin":
			return "builtin";
		case "managed":
			return "managed";
		case "agents-user":
			return "agents-user";
		default:
			return "user";
	}
}

const GROUP_ORDER: readonly SkillManageGroupId[] = ["project", "builtin", "managed", "agents-user", "user"];

export function groupManageableSkills(
	skills: readonly ManageableSkillInfo[],
	options: {
		readonly scopeFilter: SkillManageScopeFilter;
		readonly keyword: string;
	},
): SkillManageGroup[] {
	const { standalone } = splitManageableSkills(skills);
	const keyword = options.keyword.trim();
	const buckets = new Map<SkillManageGroupId, ManageableSkillInfo[]>();

	for (const skill of standalone) {
		if (options.scopeFilter === "global" && !isGlobalScopedSkill(skill.scopeBucket)) continue;
		if (options.scopeFilter === "project" && !isProjectScopedSkill(skill.scopeBucket)) continue;
		if (!matchesKeyword(skill, keyword)) continue;
		const groupId = groupBucketForSkill(skill.scopeBucket);
		const list = buckets.get(groupId);
		if (list) list.push(skill);
		else buckets.set(groupId, [skill]);
	}

	const result: SkillManageGroup[] = [];
	for (const id of GROUP_ORDER) {
		const items = buckets.get(id);
		if (!items || items.length === 0) continue;
		items.sort((a, b) => getSkillDisplayName(a).localeCompare(getSkillDisplayName(b)) || a.key.localeCompare(b.key));
		result.push({ id, items });
	}
	return result;
}
