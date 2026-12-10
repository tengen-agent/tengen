import type { SkillPresentation, SkillPresentationSurface, SkillVisibility } from "@tengen-agent/capability-sdk";

export type { SkillPresentation, SkillPresentationSurface, SkillVisibility };

export type SkillProvenance =
	| { kind: "native"; scope: string }
	| { kind: "provided"; providerType: "plugin" | "sdk" | "runtime"; providerId: string }
	| { kind: "builtin"; providerId: string };

export interface SkillInfo {
	name: string;
	alias?: string;
	description: string;
	source: string;
	/** 结构化来源；缺失时按旧 source 兼容推断。 */
	provenance?: SkillProvenance;
	/** 提供方声明的产品展示策略；不影响运行时加载与调用。 */
	presentation?: SkillPresentation;
	/** 插件贡献的 skill 来源插件 ID；其它来源未定义。 */
	sourcePluginId?: string;
	type: "skill";
	/**
	 * 已解析的本地展示图标（若有）：Skill 自身声明优先，其次继承 Provider；
	 * 市场与内置映射仅在本字段缺失时补齐。
	 */
	icon?: string;
}

export interface MarketSkillMeta {
	name: string;
	description: string;
	type: "skill";
	version: string;
	author: string;
	tags: string[];
}

export interface InstalledMarketSkill {
	name: string;
	version: string;
	installedAt: string;
	source: "market";
	enabled: boolean;
	type?: "skill";
	alias?: string;
	marketDescription?: string;
}

export interface InstalledCustomSkill {
	name: string;
	version: string;
	installedAt: string;
	source: "custom";
	enabled: boolean;
	/** 由 SKILL.md 的 `metadata.type` 决定；缺省按 skill。 */
	type: "skill";
	alias?: string;
	description: string;
}

export type InstalledSkill = InstalledMarketSkill | InstalledCustomSkill;

export interface SkillMarketInstallResult {
	name: string;
	type: "skill";
	version: string;
	updated: boolean;
}

export type ManageableSkillScope =
	| "builtin"
	| "managed"
	| "agents-user"
	| "user"
	| "project"
	| "agents-project"
	| "plugin";

export interface SkillProjectOverrideSummary {
	projectKey: string;
	enabled: boolean;
}

export interface ManageableSkillInfo extends SkillInfo {
	/** 策略稳定键（如 `agents-user:git-operations`），插件技能为 `plugin:<pluginId>:<name>`。 */
	key: string;
	scopeBucket: ManageableSkillScope;
	filePath: string;
	globalEnabled: boolean;
	/** 当前选定项目的显式覆写；undefined 表示跟随全局默认。 */
	projectOverride?: boolean;
	effectiveEnabled: boolean;
	/** 所有对该技能设置了显式覆写的项目列表（供全局视图展示）。 */
	overrideProjects: SkillProjectOverrideSummary[];
	/** 插件附带技能随所属插件整体启停，不在技能页独立开关。 */
	canToggle: boolean;
	canUninstall: boolean;
	version?: string;
	installSource?: "market" | "custom";
}

export interface DesktopSkillsApi {
	/**
	 * 列出可调用资源。
	 * @param cwd 当前会话/项目 cwd，用于发现项目级 `<cwd>/.agents/skills` 与 `<cwd>/.tengen/skills`；省略则仅列全局来源。
	 */
	list(cwd?: string): Promise<SkillInfo[]>;
	/**
	 * 列出能力管理页使用的全量技能（包含已禁用项及全局/项目级开关状态）。
	 * @param cwd 可选项目根目录；传入时同时发现项目级技能并计算该项目的覆写状态。
	 */
	listManageable(cwd?: string): Promise<ManageableSkillInfo[]>;
	/** 设置指定技能的全局默认开关状态。 */
	setGlobalEnabled(skillKey: string, enabled: boolean): Promise<{ key: string; enabled: boolean }>;
	/** 为指定项目设置显式技能开关覆写（优先于全局默认）。 */
	setProjectOverride(
		cwd: string,
		skillKey: string,
		enabled: boolean,
	): Promise<{ key: string; cwd: string; enabled: boolean }>;
	/** 清除指定项目的显式技能开关覆写，恢复跟随全局默认。 */
	clearProjectOverride(cwd: string, skillKey: string): Promise<{ key: string; cwd: string }>;
	/**
	 * 官方能力市场已随 tengen 服务端下线（ADR-0156），调用会直接报错。
	 * 合同保留是因为插件 SDK 的 `skills.installFromMarket` 仍是公开 API。
	 */
	installFromMarketSlug(type: "skill", slug: string): Promise<SkillMarketInstallResult>;
	importCustom(archiveBuffer: ArrayBuffer): Promise<{ name: string; type: "skill" }>;
	uninstall(name: string, type: "skill"): Promise<void>;
	toggle(name: string): Promise<void>;
	getMarketManifest(): Promise<Record<string, InstalledSkill>>;
	getSkillMdPath(name: string, type: "skill", cwd?: string): Promise<string>;
}
