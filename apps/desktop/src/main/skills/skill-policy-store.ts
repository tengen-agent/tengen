import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";
import {
	EMPTY_SKILL_ACTIVATION_POLICY,
	parseSkillActivationPolicy,
	SKILL_ACTIVATION_POLICY_SCHEMA_VERSION,
	type SkillActivationPolicy,
} from "@tengen/coding-agent/resources";
import { isSshProjectUri, normalizeProjectCwd } from "@tengen/ssh-transport";
import { atomicWriteJSON } from "@tengen/toolkit/atomic-write";
import { DEFAULT_CONVERSATION_CWD } from "../config/desktop-config-store.js";

const SKILL_POLICY_FILE_NAME = "skill-policies.json";

export function getSkillPolicyPath(): string {
	return join(getTengenHomePath(), SKILL_POLICY_FILE_NAME);
}

function normalizeLocalPath(input: string, platform: NodeJS.Platform = process.platform): string {
	const resolved = resolve(input).replaceAll("\\", "/");
	const stripped = resolved.length > 1 && !/^[A-Za-z]:\/$/.test(resolved) ? resolved.replace(/\/+$/, "") : resolved;
	return platform === "win32" ? stripped.toLowerCase() : stripped;
}

/**
 * 将本地路径、默认「对话」项目的 per-session 子目录（ADR-0007）或 SSH 项目 URI
 * 归一化为稳定的项目策略键。
 */
export function normalizeSkillPolicyProjectKey(
	cwd: string,
	options: {
		readonly defaultConversationCwd?: string;
		readonly platform?: NodeJS.Platform;
	} = {},
): string {
	const trimmed = cwd.trim();
	if (isSshProjectUri(trimmed)) {
		return normalizeProjectCwd(trimmed, (value) => value);
	}
	const platform = options.platform ?? process.platform;
	const normalized = normalizeLocalPath(trimmed, platform);
	const defaultCwd = options.defaultConversationCwd ?? DEFAULT_CONVERSATION_CWD;
	if (defaultCwd) {
		const normalizedDefault = normalizeLocalPath(defaultCwd, platform);
		if (normalized === normalizedDefault || normalized.startsWith(`${normalizedDefault}/`)) {
			return normalizedDefault;
		}
	}
	return normalized;
}

export function readSkillActivationPolicy(policyPath: string = getSkillPolicyPath()): SkillActivationPolicy {
	if (!existsSync(policyPath)) return EMPTY_SKILL_ACTIVATION_POLICY;
	try {
		return parseSkillActivationPolicy(JSON.parse(readFileSync(policyPath, "utf-8")));
	} catch {
		return EMPTY_SKILL_ACTIVATION_POLICY;
	}
}

export function writeSkillActivationPolicy(
	policy: SkillActivationPolicy,
	policyPath: string = getSkillPolicyPath(),
): void {
	const normalized = parseSkillActivationPolicy({
		schemaVersion: SKILL_ACTIVATION_POLICY_SCHEMA_VERSION,
		global: policy.global,
		projects: policy.projects,
	});
	atomicWriteJSON(policyPath, normalized);
}

export function setGlobalSkillPolicyEnabled(
	skillKey: string,
	enabled: boolean,
	policyPath: string = getSkillPolicyPath(),
): SkillActivationPolicy {
	const current = readSkillActivationPolicy(policyPath);
	const next: SkillActivationPolicy = {
		schemaVersion: SKILL_ACTIVATION_POLICY_SCHEMA_VERSION,
		global: { ...current.global, [skillKey]: enabled },
		projects: current.projects,
	};
	writeSkillActivationPolicy(next, policyPath);
	return next;
}

export function setProjectSkillPolicyOverride(
	cwd: string,
	skillKey: string,
	enabled: boolean,
	options: {
		readonly policyPath?: string;
		readonly defaultConversationCwd?: string;
		readonly platform?: NodeJS.Platform;
	} = {},
): SkillActivationPolicy {
	const policyPath = options.policyPath ?? getSkillPolicyPath();
	const projectKey = normalizeSkillPolicyProjectKey(cwd, options);
	const current = readSkillActivationPolicy(policyPath);
	const existingProject = current.projects[projectKey] ?? {};
	const next: SkillActivationPolicy = {
		schemaVersion: SKILL_ACTIVATION_POLICY_SCHEMA_VERSION,
		global: current.global,
		projects: {
			...current.projects,
			[projectKey]: {
				...existingProject,
				[skillKey]: enabled,
			},
		},
	};
	writeSkillActivationPolicy(next, policyPath);
	return next;
}

export function clearProjectSkillPolicyOverride(
	cwd: string,
	skillKey: string,
	options: {
		readonly policyPath?: string;
		readonly defaultConversationCwd?: string;
		readonly platform?: NodeJS.Platform;
	} = {},
): SkillActivationPolicy {
	const policyPath = options.policyPath ?? getSkillPolicyPath();
	const projectKey = normalizeSkillPolicyProjectKey(cwd, options);
	const current = readSkillActivationPolicy(policyPath);
	const existingProject = current.projects[projectKey];
	if (!existingProject || !(skillKey in existingProject)) return current;
	const nextProject = { ...existingProject };
	delete nextProject[skillKey];
	const nextProjects = { ...current.projects };
	if (Object.keys(nextProject).length === 0) {
		delete nextProjects[projectKey];
	} else {
		nextProjects[projectKey] = nextProject;
	}
	const next: SkillActivationPolicy = {
		schemaVersion: SKILL_ACTIVATION_POLICY_SCHEMA_VERSION,
		global: current.global,
		projects: nextProjects,
	};
	writeSkillActivationPolicy(next, policyPath);
	return next;
}

export function listSkillPolicyProjectOverrides(
	policy: SkillActivationPolicy,
	skillKey: string,
): Array<{ projectKey: string; enabled: boolean }> {
	const result: Array<{ projectKey: string; enabled: boolean }> = [];
	for (const [projectKey, overrides] of Object.entries(policy.projects)) {
		const value = overrides[skillKey];
		if (typeof value === "boolean") {
			result.push({ projectKey, enabled: value });
		}
	}
	return result;
}
