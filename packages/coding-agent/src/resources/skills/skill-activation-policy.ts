import type { ResourcePathPort } from "../contracts/resource-access.js";
import type { Skill } from "./contracts.js";

export const SKILL_ACTIVATION_POLICY_SCHEMA_VERSION = 1;

/**
 * 参与全局/项目级激活策略控制的技能来源桶。
 * 插件贡献技能归属于插件生命周期（ADR-0049），不在此层独立拆散控制。
 */
export type SkillPolicyScope = "builtin" | "managed" | "agents-user" | "user" | "project" | "agents-project";

export interface SkillActivationPolicy {
	readonly schemaVersion: number;
	readonly global: Readonly<Record<string, boolean>>;
	readonly projects: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
}

export interface SkillPolicyScopeLocations {
	readonly managedSkillsDir: string;
	readonly builtinSkillsDir?: string;
}

export interface SkillActivationEvaluation {
	readonly key: string;
	readonly globalEnabled: boolean;
	readonly projectOverride: boolean | undefined;
	readonly effectiveEnabled: boolean;
}

export const EMPTY_SKILL_ACTIVATION_POLICY: SkillActivationPolicy = Object.freeze({
	schemaVersion: SKILL_ACTIVATION_POLICY_SCHEMA_VERSION,
	global: Object.freeze({}),
	projects: Object.freeze({}),
});

export function buildSkillPolicyKey(scope: SkillPolicyScope, name: string): string {
	return `${scope}:${name}`;
}

function isUnderDirectory(paths: ResourcePathPort, rootDir: string, filePath: string): boolean {
	const resolvedRoot = paths.resolve(rootDir);
	const resolvedFile = paths.resolve(filePath);
	const relativePath = paths.relative(resolvedRoot, resolvedFile);
	return (
		relativePath !== "" &&
		relativePath !== ".." &&
		!relativePath.startsWith(`..${paths.separator}`) &&
		!paths.isAbsolute(relativePath)
	);
}

/**
 * 将运行时发现的 Skill 映射到稳定策略桶。
 * 返回 null 表示该技能不受策略表控制（例如插件自带技能）。
 */
export function resolveSkillPolicyScope(
	skill: Pick<Skill, "filePath" | "source">,
	locations: SkillPolicyScopeLocations,
	paths: ResourcePathPort,
): SkillPolicyScope | null {
	if (locations.builtinSkillsDir && isUnderDirectory(paths, locations.builtinSkillsDir, skill.filePath)) {
		return "builtin";
	}
	if (isUnderDirectory(paths, locations.managedSkillsDir, skill.filePath)) {
		return "managed";
	}
	switch (skill.source) {
		case "builtin":
			return "builtin";
		case "agents-user":
			return "agents-user";
		case "agents-project":
			return "agents-project";
		case "user":
			return "user";
		case "project":
			return "project";
		default:
			return null;
	}
}

function parseBooleanRecord(raw: unknown): Record<string, boolean> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const result: Record<string, boolean> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (key.length > 0 && typeof value === "boolean") {
			result[key] = value;
		}
	}
	return result;
}

export function parseSkillActivationPolicy(raw: unknown): SkillActivationPolicy {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return EMPTY_SKILL_ACTIVATION_POLICY;
	}
	const record = raw as Record<string, unknown>;
	const schemaVersion =
		typeof record.schemaVersion === "number" && Number.isInteger(record.schemaVersion) && record.schemaVersion > 0
			? record.schemaVersion
			: SKILL_ACTIVATION_POLICY_SCHEMA_VERSION;
	const global = parseBooleanRecord(record.global);
	const projects: Record<string, Record<string, boolean>> = {};
	if (record.projects && typeof record.projects === "object" && !Array.isArray(record.projects)) {
		for (const [projectKey, entries] of Object.entries(record.projects)) {
			if (!projectKey) continue;
			const parsed = parseBooleanRecord(entries);
			if (Object.keys(parsed).length > 0) {
				projects[projectKey] = parsed;
			}
		}
	}
	return { schemaVersion, global, projects };
}

/**
 * 解析技能在指定项目上下文中的激活状态：
 * 项目显式覆写（true/false）优先于全局设定，两者均缺省时回退 defaultEnabled。
 */
export function evaluateSkillActivation(input: {
	readonly key: string;
	readonly policy: SkillActivationPolicy;
	readonly projectKey?: string;
	readonly defaultEnabled?: boolean;
}): SkillActivationEvaluation {
	const fallback = input.defaultEnabled ?? true;
	const globalExplicit = input.policy.global[input.key];
	const globalEnabled = typeof globalExplicit === "boolean" ? globalExplicit : fallback;
	const projectMap = input.projectKey ? input.policy.projects[input.projectKey] : undefined;
	const projectExplicit = projectMap?.[input.key];
	const projectOverride = typeof projectExplicit === "boolean" ? projectExplicit : undefined;
	const effectiveEnabled = projectOverride ?? globalEnabled;
	return {
		key: input.key,
		globalEnabled,
		projectOverride,
		effectiveEnabled,
	};
}
