import type {
	EventBus,
	ExtensionCommandExecutor,
	ExtensionFactory,
	ExtensionFactoryLoader,
	LoadExtensionsResult,
} from "../../extensions/index.js";
import type { Theme } from "../../theme/index.js";
import type { PromptTemplate } from "../prompts/index.js";
import type { Skill } from "../skills/index.js";
import type { ResourceDiagnostic } from "./diagnostics.js";
import type { ResourceAccessPort } from "./resource-access.js";
import type {
	ResourceDiscoveryScope,
	ResourcePackageRuntime,
	ResourcePathMetadata,
	ResourceSettingsPort,
} from "./resource-source.js";

export interface ResourceExtensionPaths {
	skillPaths?: Array<{ path: string; metadata: ResourcePathMetadata }>;
	promptPaths?: Array<{ path: string; metadata: ResourcePathMetadata }>;
	themePaths?: Array<{ path: string; metadata: ResourcePathMetadata }>;
}

export interface SkillResourceLocations {
	readonly managedSkillsDir: string;
	readonly manifestPath: string;
	/** 全局/项目级技能激活策略文件路径（skill-policies.json）。缺省时不启用策略表。 */
	readonly policyPath?: string;
	/** 当前会话对应的归一化项目策略键；缺省时仅应用全局策略。 */
	readonly projectPolicyKey?: string;
	/** App 内置技能目录，用于在策略解析时准确识别 builtin 来源桶。 */
	readonly builtinSkillsDir?: string;
}

export type ThemeResourceParser = (path: string, content: string) => Theme;

export interface SessionResourceRuntime {
	getExtensions(): LoadExtensionsResult;
	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] };
	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> };
	getSystemPrompt(): string | undefined;
	getAppendSystemPrompt(): string[];
	getPathMetadata(): Map<string, ResourcePathMetadata>;
	extendResources(paths: ResourceExtensionPaths, signal?: AbortSignal): Promise<void>;
	setAdditionalSkillPaths(paths: string[], signal?: AbortSignal): Promise<void>;
	setRuntimeSkillPaths(paths: string[], signal?: AbortSignal): Promise<void>;
	setAdditionalExtensionPaths(paths: string[]): void;
	reloadSkills(signal?: AbortSignal): Promise<void>;
	reload(): Promise<void>;
	refreshSkillsIfChanged(signal?: AbortSignal): Promise<boolean>;
	refreshContextResourcesIfChanged(signal?: AbortSignal): Promise<boolean>;
}

export interface SessionResourceRuntimeOptions {
	cwd: string;
	/** Workspace discovery includes project resources. Global discovery only includes global and explicit resources. */
	scope?: ResourceDiscoveryScope;
	agentDir: string;
	resourceAccess: ResourceAccessPort;
	themeParser: ThemeResourceParser;
	extensionFactoryLoader: ExtensionFactoryLoader;
	extensionCommandExecutor: ExtensionCommandExecutor;
	skillLocations: SkillResourceLocations;
	packages: ResourcePackageRuntime;
	settings?: ResourceSettingsPort;
	eventBus?: EventBus;
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	/** Dynamic host/plugin Skill paths known before the first reload. */
	runtimeSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	additionalThemePaths?: string[];
	extensionFactories?: ExtensionFactory[];
	noExtensions?: boolean;
	noSkills?: boolean;
	/** 管理界面枚举模式：跳过禁用策略与 settings 覆写过滤，返回全量发现技能。 */
	includeDisabledSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	includeAgentSkills?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string;
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	systemPromptOverride?: (base: string | undefined) => string | undefined;
	appendSystemPromptOverride?: (base: string[]) => string[];
}
