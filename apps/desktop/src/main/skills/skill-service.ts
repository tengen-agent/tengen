import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";
import { buildSkillPolicyKey, evaluateSkillActivation, type SkillPolicyScope } from "@tengen/coding-agent/resources";
import { resolvePluginText } from "@tengen-agent/plugin-sdk";
import type { AppMonitorResourceOperation } from "../../preload/api-types/app-monitor.js";
import type {
	ManageableSkillInfo,
	ManageableSkillScope,
	SkillPresentation,
	SkillProvenance,
} from "../../preload/api-types/skills.js";
import { resolveProvidedSkillPresentationIcon } from "../../shared/ability-presentation.js";
import { removeAbilityLedgerEntry } from "../abilities/ability-ledger.js";
import type { AbilityLifecycleLogContext } from "../abilities/ability-lifecycle-log.js";
import {
	installedPluginAssetUrl,
	resolveInstalledPluginPresentationIcon,
} from "../abilities/presentation/installed-plugin-presentation.js";
import { loadSkillPackagePresentationIcon } from "../abilities/presentation/skill-package-presentation.js";
import { createDesktopSkillResourceRuntime } from "../agent-runtime/resource-runtime.js";
import { recordAppMonitorEvent } from "../app-monitor/app-monitor-service.js";
import {
	builtinSkillText,
	getBuiltinSkillPaths,
	isBuiltinSkillFile,
	readBuiltinSkillsManifest,
} from "../builtin-skills.js";
import { readDesktopConfig } from "../config/desktop-config-store.js";
import { getAppLanguage } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { listPlugins, pluginAgentContributionService } from "../plugins/plugin-catalog.js";
import {
	clearProjectSkillPolicyOverride,
	listSkillPolicyProjectOverrides,
	normalizeSkillPolicyProjectKey,
	readSkillActivationPolicy,
	setGlobalSkillPolicyEnabled,
	setProjectSkillPolicyOverride,
} from "./skill-policy-store.js";
import { buildPluginSkillSources, findPluginSkillSource, resolvePluginSkillPresentation } from "./skill-provenance.js";

const skillsLog = getAppLogger("skills");
const skillsBaseDir = join(getTengenHomePath(), "skills");
const manifestPath = join(getTengenHomePath(), "skills-manifest.json");

function isManagedSkillFile(filePath: string): boolean {
	const path = relative(skillsBaseDir, filePath);
	return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export type InstalledSkillType = "skill";

export interface InstalledMarketSkill {
	name: string;
	version: string;
	installedAt: string;
	source: "market";
	enabled: boolean;
	type?: InstalledSkillType;
	alias?: string;
	marketDescription?: string;
}

export interface InstalledCustomSkill {
	name: string;
	version: string;
	installedAt: string;
	source: "custom";
	enabled: boolean;
	type: InstalledSkillType;
	provenance?: SkillProvenance;
	alias?: string;
	description: string;
}

export type InstalledSkill = InstalledMarketSkill | InstalledCustomSkill;

export interface ListedSkill {
	name: string;
	alias?: string;
	description: string;
	source: string;
	/** 结构化来源；缺失时按旧 source 兼容推断。 */
	provenance?: SkillProvenance;
	/** 插件贡献的 skill 来源插件 ID；其它来源未定义。 */
	sourcePluginId?: string;
	/** 产品界面的展示策略；不影响运行时加载与调用。 */
	presentation?: SkillPresentation;
	type: InstalledSkillType;
	/** 插件贡献 skill 时带宿主插件 iconUrl，供命令区 / 能力页展示。 */
	icon?: string;
}

export function getSkillBaseDir(): string {
	return skillsBaseDir;
}

export function recordSkillResourceEvent(input: {
	name: string;
	type: InstalledSkillType;
	source?: "market" | "custom";
	operation: AppMonitorResourceOperation;
	logContext?: AbilityLifecycleLogContext;
}): void {
	try {
		recordAppMonitorEvent(
			{
				type: "resource.lifecycle",
				resourceKind: input.type,
				operation: input.operation,
				resourceId: input.name,
				...(input.source ? { source: input.source } : {}),
			},
			input.logContext,
		);
	} catch {
		// Monitoring must not affect skill operations.
	}
}

export function readSkillsManifest(): Record<string, InstalledSkill> {
	if (!existsSync(manifestPath)) return {};
	try {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, InstalledSkill>;
		for (const [name, entry] of Object.entries(manifest)) {
			// 场景功能已移除：旧清单里遗留的 scene 条目不再对应任何可加载资源。
			if ((entry as { type?: string }).type === "scene") {
				delete manifest[name];
				continue;
			}
			if (entry.enabled === undefined) entry.enabled = true;
		}
		return manifest;
	} catch {
		return {};
	}
}

export function writeSkillsManifest(manifest: Record<string, InstalledSkill>): void {
	const dir = dirname(manifestPath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
}

export function ensureDirWritable(dir: string): void {
	if (!existsSync(dir)) return;
	try {
		const mode = statSync(dir).mode & 0o777;
		if ((mode & 0o200) === 0) chmodSync(dir, mode | 0o200);
	} catch {
		// Let the following write operation report the concrete error.
	}
}

export class SkillService {
	async list(cwd?: string): Promise<ListedSkill[]> {
		const desktopConfig = await readDesktopConfig();
		const includeAgentSkills = desktopConfig.experimental?.agentSkills !== false;
		const pluginRuntime = pluginAgentContributionService.buildRuntimeConfig();
		const skillPathContributions = pluginRuntime?.skillPathContributions ?? [];
		const pluginSkillPaths = skillPathContributions.flatMap((contribution) => contribution.paths);
		const builtinSkillPaths = getBuiltinSkillPaths();
		const loader = createDesktopSkillResourceRuntime({
			includeAgentSkills,
			cwd,
			additionalSkillPaths: [...pluginSkillPaths, ...builtinSkillPaths],
		});
		await loader.reload();
		const { skills } = loader.getSkills();
		const manifest = readSkillsManifest();
		const builtinManifest = readBuiltinSkillsManifest();
		// Provider 呈现由本地包解析：ability.json 优先，plugin.json 作为品牌回退。
		const plugins = listPlugins();
		const pluginById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
		const pluginIconById = new Map(
			plugins.map((plugin) => {
				try {
					return [plugin.id, resolveInstalledPluginPresentationIcon(plugin)] as const;
				} catch (error) {
					skillsLog.warn(`plugin ${plugin.id} presentation ignored`, error);
					return [plugin.id, plugin.iconUrl] as const;
				}
			}),
		);
		const pluginSources = buildPluginSkillSources(skillPathContributions, pluginIconById);
		const language = getAppLanguage();
		const listed = skills
			.map((skill) => {
				const isBuiltin = isBuiltinSkillFile(skill.filePath);
				const builtinEntry = isBuiltin ? builtinManifest[skill.name] : undefined;
				const entry = !isBuiltin && isManagedSkillFile(skill.filePath) ? manifest[skill.name] : undefined;
				return { skill, isBuiltin, builtinEntry, entry };
			})
			.filter(({ skill, isBuiltin, builtinEntry, entry }) =>
				// 运行时 loader 已按 skill-policies.json 与 skills-manifest.json 评估当前项目生效态
				// （含“全局禁用、本项目开启”覆写）；这里仅过滤未在清单中启用的内置技能或无清单的 market 孤立项。
				isBuiltin ? Boolean(builtinEntry?.enabled) : skill.source === "market" ? Boolean(entry) : true,
			)
			.map(({ skill, isBuiltin, builtinEntry, entry }): ListedSkill => {
				const pluginSource = isBuiltin ? undefined : findPluginSkillSource(skill.filePath, pluginSources);
				const sourcePlugin = pluginSource ? pluginById.get(pluginSource.pluginId) : undefined;
				const presentation =
					pluginSource && sourcePlugin
						? resolvePluginSkillPresentation(pluginSource, skill.name, (raw) => {
								const resolved = resolvePluginText(
									raw,
									sourcePlugin.locales,
									language,
									sourcePlugin.defaultLocale,
								);
								const placeholder = raw.match(/^%([^%]+)%$/);
								return placeholder && resolved === placeholder[1] ? undefined : resolved;
							})
						: undefined;
				let declaredIcon: string | undefined;
				try {
					declaredIcon = loadSkillPackagePresentationIcon({
						filePath: skill.filePath,
						baseDir: skill.baseDir,
						...(sourcePlugin
							? { assetUrlResolver: (absolutePath) => installedPluginAssetUrl(sourcePlugin, absolutePath) }
							: {}),
					});
				} catch (error) {
					skillsLog.warn(`skill ${skill.name} presentation ignored`, error);
				}
				const icon = resolveProvidedSkillPresentationIcon({
					skillIcon: declaredIcon,
					providerIcon: pluginSource?.icon,
				});
				return {
					name: skill.name,
					// 内置 Skill 的展示文案跟随宿主语言（catalog 缺译才回落清单里的中文）。
					alias: isBuiltin
						? builtinSkillText(skill.name, "name", builtinEntry?.alias || skill.alias)
						: skill.alias || entry?.alias,
					description: isBuiltin
						? (builtinSkillText(skill.name, "description", builtinEntry?.description) ?? skill.description)
						: (entry?.source === "market" ? entry.marketDescription : entry?.description) || skill.description,
					source: isBuiltin ? "builtin" : pluginSource ? "plugin" : skill.source,
					provenance: isBuiltin
						? { kind: "builtin", providerId: "tengen" }
						: pluginSource
							? { kind: "provided", providerType: "plugin", providerId: pluginSource.pluginId }
							: (skill.provenance ?? { kind: "native", scope: skill.source }),
					...(presentation ? { presentation } : {}),
					...(pluginSource ? { sourcePluginId: pluginSource.pluginId } : {}),
					type: "skill",
					...(icon ? { icon } : {}),
				};
			});

		const bySource: Record<string, number> = {};
		for (const item of listed) bySource[item.source] = (bySource[item.source] ?? 0) + 1;
		skillsLog.debug("skills listed", {
			scope: cwd ? "workspace" : "global",
			includeAgentSkills,
			total: listed.length,
			bySource,
		});
		return listed;
	}

	async listManageable(cwd?: string): Promise<ManageableSkillInfo[]> {
		const desktopConfig = await readDesktopConfig();
		const includeAgentSkills = desktopConfig.experimental?.agentSkills !== false;
		const pluginRuntime = pluginAgentContributionService.buildRuntimeConfig();
		const skillPathContributions = pluginRuntime?.skillPathContributions ?? [];
		const pluginSkillPaths = skillPathContributions.flatMap((contribution) => contribution.paths);
		const builtinSkillPaths = getBuiltinSkillPaths();
		const loader = createDesktopSkillResourceRuntime({
			includeAgentSkills,
			cwd,
			additionalSkillPaths: [...pluginSkillPaths, ...builtinSkillPaths],
			includeDisabledSkills: true,
		});
		await loader.reload();
		const { skills } = loader.getSkills();
		const manifest = readSkillsManifest();
		const builtinManifest = readBuiltinSkillsManifest();
		const policy = readSkillActivationPolicy();
		const projectKey = cwd ? normalizeSkillPolicyProjectKey(cwd) : undefined;
		const plugins = listPlugins();
		const pluginById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
		const pluginIconById = new Map(
			plugins.map((plugin) => {
				try {
					return [plugin.id, resolveInstalledPluginPresentationIcon(plugin)] as const;
				} catch (error) {
					skillsLog.warn(`plugin ${plugin.id} presentation ignored`, error);
					return [plugin.id, plugin.iconUrl] as const;
				}
			}),
		);
		const pluginSources = buildPluginSkillSources(skillPathContributions, pluginIconById);
		const language = getAppLanguage();

		return skills
			.map((skill) => {
				const isBuiltin = isBuiltinSkillFile(skill.filePath);
				const builtinEntry = isBuiltin ? builtinManifest[skill.name] : undefined;
				const managed = !isBuiltin && isManagedSkillFile(skill.filePath);
				const entry = managed ? manifest[skill.name] : undefined;
				return { skill, isBuiltin, builtinEntry, managed, entry };
			})
			.filter(({ skill, isBuiltin, builtinEntry, entry }) =>
				isBuiltin ? Boolean(builtinEntry?.enabled) : skill.source === "market" ? Boolean(entry) : true,
			)
			.map(({ skill, isBuiltin, builtinEntry, managed, entry }): ManageableSkillInfo => {
				const pluginSource = isBuiltin ? undefined : findPluginSkillSource(skill.filePath, pluginSources);
				const sourcePlugin = pluginSource ? pluginById.get(pluginSource.pluginId) : undefined;
				const presentation =
					pluginSource && sourcePlugin
						? resolvePluginSkillPresentation(pluginSource, skill.name, (raw) => {
								const resolved = resolvePluginText(
									raw,
									sourcePlugin.locales,
									language,
									sourcePlugin.defaultLocale,
								);
								const placeholder = raw.match(/^%([^%]+)%$/);
								return placeholder && resolved === placeholder[1] ? undefined : resolved;
							})
						: undefined;
				let declaredIcon: string | undefined;
				try {
					declaredIcon = loadSkillPackagePresentationIcon({
						filePath: skill.filePath,
						baseDir: skill.baseDir,
						...(sourcePlugin
							? { assetUrlResolver: (absolutePath) => installedPluginAssetUrl(sourcePlugin, absolutePath) }
							: {}),
					});
				} catch (error) {
					skillsLog.warn(`skill ${skill.name} presentation ignored`, error);
				}
				const icon = resolveProvidedSkillPresentationIcon({
					skillIcon: declaredIcon,
					providerIcon: pluginSource?.icon,
				});

				const scopeBucket: ManageableSkillScope = isBuiltin
					? "builtin"
					: pluginSource
						? "plugin"
						: managed
							? "managed"
							: skill.source === "agents-user" ||
									skill.source === "agents-project" ||
									skill.source === "project" ||
									skill.source === "user"
								? skill.source
								: "user";

				if (scopeBucket === "plugin") {
					const pluginEnabled = sourcePlugin?.enabled ?? true;
					return {
						key: `plugin:${pluginSource?.pluginId ?? "unknown"}:${skill.name}`,
						scopeBucket,
						filePath: skill.filePath,
						name: skill.name,
						alias: skill.alias || entry?.alias,
						description: skill.description,
						source: "plugin",
						provenance: {
							kind: "provided",
							providerType: "plugin",
							providerId: pluginSource?.pluginId ?? "unknown",
						},
						...(presentation ? { presentation } : {}),
						...(pluginSource ? { sourcePluginId: pluginSource.pluginId } : {}),
						type: "skill",
						...(icon ? { icon } : {}),
						globalEnabled: pluginEnabled,
						projectOverride: undefined,
						effectiveEnabled: pluginEnabled,
						overrideProjects: [],
						canToggle: false,
						canUninstall: false,
					};
				}

				const policyScope: SkillPolicyScope = scopeBucket;
				const key = buildSkillPolicyKey(policyScope, skill.name);
				const defaultEnabled = scopeBucket === "managed" ? (entry?.enabled ?? true) : true;
				const evaluation = evaluateSkillActivation({
					key,
					policy,
					projectKey,
					defaultEnabled,
				});
				return {
					key,
					scopeBucket,
					filePath: skill.filePath,
					name: skill.name,
					alias: isBuiltin
						? builtinSkillText(skill.name, "name", builtinEntry?.alias || skill.alias)
						: skill.alias || entry?.alias,
					description: isBuiltin
						? (builtinSkillText(skill.name, "description", builtinEntry?.description) ?? skill.description)
						: (entry?.source === "market" ? entry.marketDescription : entry?.description) || skill.description,
					source: isBuiltin ? "builtin" : skill.source,
					provenance: isBuiltin
						? { kind: "builtin", providerId: "tengen" }
						: (skill.provenance ?? { kind: "native", scope: skill.source }),
					type: "skill",
					...(icon ? { icon } : {}),
					globalEnabled: evaluation.globalEnabled,
					projectOverride: evaluation.projectOverride,
					effectiveEnabled: evaluation.effectiveEnabled,
					overrideProjects: listSkillPolicyProjectOverrides(policy, key),
					canToggle: true,
					canUninstall: scopeBucket === "managed" && Boolean(entry),
					...(entry?.version ? { version: entry.version } : {}),
					...(entry?.source ? { installSource: entry.source } : {}),
				};
			});
	}

	setGlobalEnabled(skillKey: string, enabled: boolean): { key: string; enabled: boolean } {
		setGlobalSkillPolicyEnabled(skillKey, enabled);
		if (skillKey.startsWith("managed:")) {
			const name = skillKey.slice("managed:".length);
			const manifest = readSkillsManifest();
			const entry = manifest[name];
			if (entry && entry.enabled !== enabled) {
				entry.enabled = enabled;
				writeSkillsManifest(manifest);
				recordSkillResourceEvent({
					name,
					type: "skill",
					source: entry.source,
					operation: enabled ? "enabled" : "disabled",
				});
			}
		}
		return { key: skillKey, enabled };
	}

	setProjectOverride(cwd: string, skillKey: string, enabled: boolean): { key: string; cwd: string; enabled: boolean } {
		setProjectSkillPolicyOverride(cwd, skillKey, enabled);
		return { key: skillKey, cwd, enabled };
	}

	clearProjectOverride(cwd: string, skillKey: string): { key: string; cwd: string } {
		clearProjectSkillPolicyOverride(cwd, skillKey);
		return { key: skillKey, cwd };
	}

	getManifest(): Record<string, InstalledSkill> {
		return readSkillsManifest();
	}

	setEnabled(name: string, enabled: boolean): { name: string; enabled: boolean } {
		const manifest = readSkillsManifest();
		const entry = manifest[name];
		if (!entry) throw new Error(`Skill "${name}" is not installed`);
		setGlobalSkillPolicyEnabled(buildSkillPolicyKey("managed", name), enabled);
		if (entry.enabled !== enabled) {
			entry.enabled = enabled;
			writeSkillsManifest(manifest);
			recordSkillResourceEvent({
				name,
				type: "skill",
				source: entry.source,
				operation: enabled ? "enabled" : "disabled",
			});
		}
		return { name, enabled: entry.enabled };
	}

	toggle(name: string): { name: string; enabled: boolean } {
		const entry = readSkillsManifest()[name];
		if (!entry) throw new Error(`Skill "${name}" is not installed`);
		return this.setEnabled(name, !entry.enabled);
	}

	async uninstall(name: string): Promise<void> {
		const manifest = readSkillsManifest();
		const baseDir = getSkillBaseDir();
		ensureDirWritable(baseDir);
		const skillDir = join(baseDir, name);
		const previous = manifest[name];
		if (existsSync(skillDir)) {
			ensureDirWritable(skillDir);
			await rm(skillDir, { recursive: true, force: true });
		}
		delete manifest[name];
		writeSkillsManifest(manifest);
		removeAbilityLedgerEntry("skill", name);
		recordSkillResourceEvent({
			name,
			type: "skill",
			source: previous?.source,
			operation: "uninstalled",
		});
	}
}

const desktopSkillService = new SkillService();

export function getDesktopSkillService(): SkillService {
	return desktopSkillService;
}
