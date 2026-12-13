import type { SettingsTab } from "@shared/store/atoms";

export type SettingsTabLabelKey =
	| "tabUsage"
	| "tabGeneral"
	| "tabLauncher"
	| "tabAppearance"
	| "tabConversation"
	| "tabContext"
	| "tabModels"
	| "tabIm"
	| "tabWebhook"
	| "tabSpaces"
	| "tabArchive"
	| "tabShortcuts"
	| "tabAppshot"
	| "tabEnvironment"
	| "tabStorage"
	| "tabKnowledge"
	| "tabPet"
	| "tabPermissions"
	| "tabRemote"
	| "tabSshHosts"
	| "tabExperimental"
	| "tabAbout";

export type SettingsTabGroup = "preferences" | "agent" | "workspace" | "connectivity" | "system";

export type SettingsTabGroupLabelKey =
	| "tabGroupPreferences"
	| "tabGroupAgent"
	| "tabGroupWorkspace"
	| "tabGroupConnectivity"
	| "tabGroupSystem";

export interface SettingsTabRegistration {
	key: SettingsTab;
	group: SettingsTabGroup;
	groupLabelKey: SettingsTabGroupLabelKey;
	label: string;
	labelKey: SettingsTabLabelKey;
	icon: string;
	iconTone?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
	macOnly?: boolean;
	windowsOnly?: boolean;
	/** 侧栏标签显示 BETA 徽标 */
	beta?: boolean;
}

export interface SettingsSectionRegistration {
	id: string;
	tab: SettingsTab;
	title: string;
	titleKey?: string;
}

export const SETTINGS_TABS: readonly SettingsTabRegistration[] = [
	// 偏好
	{
		key: "general",
		group: "preferences",
		groupLabelKey: "tabGroupPreferences",
		label: "通用设置",
		labelKey: "tabGeneral",
		icon: "icon-[solar--settings-linear]",
		iconTone: 2,
	},
	{
		key: "appearance",
		group: "preferences",
		groupLabelKey: "tabGroupPreferences",
		label: "外观",
		labelKey: "tabAppearance",
		icon: "icon-[solar--palette-linear]",
		iconTone: 8,
	},
	{
		key: "conversation",
		group: "preferences",
		groupLabelKey: "tabGroupPreferences",
		label: "对话",
		labelKey: "tabConversation",
		icon: "icon-[solar--chat-round-line-linear]",
		iconTone: 3,
	},
	{
		key: "shortcuts",
		group: "preferences",
		groupLabelKey: "tabGroupPreferences",
		label: "快捷键",
		labelKey: "tabShortcuts",
		icon: "icon-[solar--keyboard-linear]",
		iconTone: 1,
	},
	// 智能体
	{
		key: "models",
		group: "agent",
		groupLabelKey: "tabGroupAgent",
		label: "模型配置",
		labelKey: "tabModels",
		icon: "icon-[mdi--brain]",
		iconTone: 1,
	},
	{
		key: "context",
		group: "agent",
		groupLabelKey: "tabGroupAgent",
		label: "Agent配置",
		labelKey: "tabContext",
		icon: "icon-[mdi--robot-outline]",
		iconTone: 4,
	},
	{
		key: "knowledge",
		group: "agent",
		groupLabelKey: "tabGroupAgent",
		label: "知识库设置",
		labelKey: "tabKnowledge",
		icon: "icon-[solar--database-linear]",
		iconTone: 5,
	},
	{
		key: "experimental",
		group: "agent",
		groupLabelKey: "tabGroupAgent",
		label: "实验性功能",
		labelKey: "tabExperimental",
		icon: "icon-[solar--test-tube-linear]",
		iconTone: 7,
	},
	// 工作区与数据
	{
		key: "spaces",
		group: "workspace",
		groupLabelKey: "tabGroupWorkspace",
		label: "工作空间",
		labelKey: "tabSpaces",
		icon: "icon-[solar--widget-linear]",
		iconTone: 3,
	},
	{
		key: "archive",
		group: "workspace",
		groupLabelKey: "tabGroupWorkspace",
		label: "已归档",
		labelKey: "tabArchive",
		icon: "icon-[solar--archive-linear]",
		iconTone: 6,
	},
	{
		key: "usage",
		group: "workspace",
		groupLabelKey: "tabGroupWorkspace",
		label: "用量",
		labelKey: "tabUsage",
		icon: "icon-[solar--chart-2-linear]",
		iconTone: 4,
	},
	{
		key: "storage",
		group: "workspace",
		groupLabelKey: "tabGroupWorkspace",
		label: "存储空间",
		labelKey: "tabStorage",
		icon: "icon-[solar--ssd-square-linear]",
		iconTone: 2,
	},
	// 连接与渠道（MCP 管理已迁至侧栏「扩展 → 连接器」）
	{
		key: "remote",
		group: "connectivity",
		groupLabelKey: "tabGroupConnectivity",
		label: "远程连接",
		labelKey: "tabRemote",
		icon: "icon-[solar--smartphone-rotate-angle-linear]",
		iconTone: 2,
	},
	{
		key: "sshHosts",
		group: "connectivity",
		groupLabelKey: "tabGroupConnectivity",
		label: "SSH 主机",
		labelKey: "tabSshHosts",
		icon: "icon-[solar--server-linear]",
		iconTone: 3,
	},
	{
		key: "im",
		group: "connectivity",
		groupLabelKey: "tabGroupConnectivity",
		label: "Claw",
		labelKey: "tabIm",
		icon: "icon-[mdi--message-text-outline]",
		iconTone: 5,
	},
	{
		key: "webhook",
		group: "connectivity",
		groupLabelKey: "tabGroupConnectivity",
		label: "消息推送",
		labelKey: "tabWebhook",
		icon: "icon-[mdi--webhook]",
		iconTone: 7,
	},
	// 工具与系统
	{
		key: "launcher",
		group: "system",
		groupLabelKey: "tabGroupSystem",
		label: "启动器",
		labelKey: "tabLauncher",
		icon: "icon-[solar--rocket-2-linear]",
		iconTone: 7,
	},
	{
		key: "appshot",
		group: "system",
		groupLabelKey: "tabGroupSystem",
		label: "应用快照",
		labelKey: "tabAppshot",
		icon: "icon-[mdi--monitor-screenshot]",
		iconTone: 8,
		macOnly: true,
	},
	{
		key: "pet",
		group: "system",
		groupLabelKey: "tabGroupSystem",
		label: "Tengen Vivi",
		labelKey: "tabPet",
		icon: "icon-[mdi--paw-outline]",
		iconTone: 6,
	},
	{
		key: "environment",
		group: "system",
		groupLabelKey: "tabGroupSystem",
		label: "应用环境",
		labelKey: "tabEnvironment",
		icon: "icon-[mdi--package-variant-closed]",
		iconTone: 4,
	},
	{
		key: "permissions",
		group: "system",
		groupLabelKey: "tabGroupSystem",
		label: "权限管理",
		labelKey: "tabPermissions",
		icon: "icon-[mdi--shield-lock-outline]",
		iconTone: 1,
		macOnly: true,
	},
	{
		key: "about",
		group: "system",
		groupLabelKey: "tabGroupSystem",
		label: "关于",
		labelKey: "tabAbout",
		icon: "icon-[solar--info-circle-linear]",
		iconTone: 2,
	},
] as const;

export const SETTINGS_SECTIONS = [
	{ tab: "usage", id: "usage-overview", title: "概览", titleKey: "section_usage-overview" },
	{ tab: "usage", id: "usage-trend", title: "用量趋势", titleKey: "section_usage-trend" },
	{ tab: "usage", id: "usage-models", title: "模型明细", titleKey: "section_usage-models" },
	{ tab: "usage", id: "usage-heatmap", title: "每日活跃", titleKey: "section_usage-heatmap" },
	{ tab: "general", id: "general-basics", title: "基础", titleKey: "section_general-basics" },
	{ tab: "general", id: "general-notifications", title: "通知", titleKey: "section_general-notifications" },
	{ tab: "general", id: "general-network", title: "网络代理", titleKey: "section_general-network" },
	{ tab: "about", id: "about-updates", title: "版本更新", titleKey: "section_about-updates" },
	{ tab: "about", id: "about-developer", title: "开发者", titleKey: "section_about-developer" },
	{ tab: "launcher", id: "launcher-features", title: "能做什么", titleKey: "section_launcher-features" },
	{ tab: "launcher", id: "launcher-shortcut", title: "快捷键", titleKey: "section_launcher-shortcut" },
	{ tab: "remote", id: "remote-devices", title: "已配对的手机", titleKey: "section_remote-devices" },
	{ tab: "remote", id: "remote-pairing", title: "添加手机", titleKey: "section_remote-pairing" },
	{ tab: "remote", id: "remote-cloud", title: "外网访问", titleKey: "section_remote-cloud" },
	{ tab: "sshHosts", id: "ssh-hosts-list", title: "主机列表", titleKey: "section_ssh-hosts-list" },
	{ tab: "appearance", id: "appearance-mode", title: "外观模式", titleKey: "section_appearance-mode" },
	{ tab: "appearance", id: "appearance-ui-theme", title: "界面主题", titleKey: "section_appearance-ui-theme" },
	{ tab: "appearance", id: "appearance-theme", title: "主题", titleKey: "section_appearance-theme" },
	{ tab: "appearance", id: "appearance-ui-zoom", title: "界面大小", titleKey: "section_appearance-ui-zoom" },
	{
		tab: "appearance",
		id: "appearance-ui-font-size",
		title: "界面字体大小",
		titleKey: "section_appearance-ui-font-size",
	},
	{
		tab: "appearance",
		id: "appearance-process-font-size",
		title: "执行过程文字大小",
		titleKey: "section_appearance-process-font-size",
	},
	{
		tab: "appearance",
		id: "appearance-pause-animations",
		title: "失去焦点时暂停动画",
		titleKey: "section_appearance-pause-animations",
	},
	{
		tab: "appearance",
		id: "appearance-chat-background",
		title: "聊天外观",
		titleKey: "section_appearance-chat-background",
	},
	{ tab: "appearance", id: "appearance-ornament", title: "装饰件", titleKey: "section_appearance-ornament" },
	{ tab: "appearance", id: "appearance-texture", title: "纹理", titleKey: "section_appearance-texture" },
	{ tab: "appearance", id: "appearance-app-icon", title: "应用图标", titleKey: "section_appearance-app-icon" },
	{ tab: "appearance", id: "appearance-language", title: "语言", titleKey: "section_appearance-language" },
	{ tab: "conversation", id: "conversation-display", title: "显示", titleKey: "section_conversation-display" },
	{ tab: "models", id: "models-thinking", title: "思考模式", titleKey: "section_models-thinking" },
	{ tab: "models", id: "models-default", title: "默认模型", titleKey: "section_models-default" },
	{ tab: "models", id: "models-providers", title: "AI 服务", titleKey: "section_models-providers" },
	{ tab: "models", id: "models-transport", title: "OpenAI Responses 传输方式", titleKey: "section_models-transport" },
	{ tab: "models", id: "models-network", title: "网络协议", titleKey: "section_models-network" },
	{ tab: "mcp", id: "mcp-builtin-list", title: "推荐 MCP", titleKey: "section_mcp-builtin-list" },
	{ tab: "mcp", id: "mcp-builtin-available", title: "可添加的推荐 MCP", titleKey: "section_mcp-builtin-available" },
	{ tab: "mcp", id: "mcp-server-list", title: "自定义 MCP", titleKey: "section_mcp-server-list" },
	{
		tab: "mcp",
		id: "mcp-server-list-builtin",
		title: "已添加的 MCP",
		titleKey: "section_mcp-server-list-builtin",
	},
	{ tab: "mcp", id: "mcp-json", title: "编辑 JSON", titleKey: "section_mcp-json" },
	{ tab: "environment", id: "environment-runtime", title: "运行时", titleKey: "section_environment-runtime" },
	{ tab: "environment", id: "environment-tools", title: "开发工具", titleKey: "section_environment-tools" },
	{ tab: "storage", id: "storage-overview", title: "占用概览", titleKey: "section_storage-overview" },
	{ tab: "storage", id: "storage-clean", title: "清理", titleKey: "section_storage-clean" },
	{ tab: "storage", id: "storage-largest", title: "占用最大的对话和项目", titleKey: "section_storage-largest" },
	{ tab: "permissions", id: "permissions-system", title: "系统权限", titleKey: "section_permissions-system" },
	{ tab: "im", id: "imbridge-basics", title: "基础", titleKey: "section_imbridge-basics" },
	{ tab: "im", id: "imbridge-channels", title: "消息渠道", titleKey: "section_imbridge-channels" },
	{ tab: "im", id: "imbridge-status", title: "状态与日志", titleKey: "section_imbridge-status" },
	{ tab: "im", id: "imbridge-logs", title: "实时日志", titleKey: "section_imbridge-logs" },
	{ tab: "webhook", id: "webhook-channels", title: "渠道列表", titleKey: "section_webhook-channels" },
	{ tab: "shortcuts", id: "shortcuts-global", title: "全局快捷键", titleKey: "section_shortcuts-global" },
	{ tab: "appshot", id: "appshot-gesture", title: "触发快捷键", titleKey: "section_appshot-gesture" },
	{ tab: "appshot", id: "appshot-permissions", title: "权限", titleKey: "section_appshot-permissions" },
	{ tab: "spaces", id: "workspaces", title: "工作空间", titleKey: "section_workspaces" },
	{ tab: "archive", id: "archived-list", title: "归档列表", titleKey: "section_archived-list" },
	{ tab: "context", id: "agent-personalization", title: "个性化", titleKey: "section_agent-personalization" },
	{ tab: "context", id: "agent-images", title: "图片", titleKey: "section_agent-images" },
	{ tab: "context", id: "agent-experimental", title: "扩展功能", titleKey: "section_agent-experimental" },
	{ tab: "context", id: "agent-runtime", title: "运行时", titleKey: "section_agent-runtime" },
	{ tab: "knowledge", id: "knowledge-processing", title: "后台加工", titleKey: "section_knowledge-processing" },
	{ tab: "knowledge", id: "knowledge-actions", title: "手动操作", titleKey: "section_knowledge-actions" },
	{
		tab: "experimental",
		id: "experimental-features",
		title: "实验性功能",
		titleKey: "section_experimental-features",
	},
	{ tab: "experimental", id: "experimental-codemode", title: "Codemode", titleKey: "section_experimental-codemode" },
	{ tab: "pet", id: "pet-display", title: "显示与窗口", titleKey: "section_pet-display" },
	{ tab: "pet", id: "pet-behavior", title: "行为", titleKey: "section_pet-behavior" },
	{ tab: "pet", id: "pet-actions", title: "动作", titleKey: "section_pet-actions" },
	{ tab: "pet", id: "pet-decoration", title: "桌宠装饰", titleKey: "section_pet-decoration" },
	{ tab: "pet", id: "pet-developer", title: "开发调试", titleKey: "section_pet-developer" },
] as const satisfies readonly SettingsSectionRegistration[];

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];
export type RegisteredSettingsSection = (typeof SETTINGS_SECTIONS)[number];

export const SETTINGS_SECTION = Object.fromEntries(SETTINGS_SECTIONS.map((section) => [section.id, section])) as {
	[K in SettingsSectionId]: Extract<RegisteredSettingsSection, { id: K }>;
};

export function getSettingsSections(): readonly SettingsSectionRegistration[] {
	return SETTINGS_SECTIONS;
}

export function getSettingsSectionsByTab(tab: SettingsTab): SettingsSectionRegistration[] {
	return SETTINGS_SECTIONS.filter((section) => section.tab === tab);
}

export function findSettingsSection(id: string): SettingsSectionRegistration | undefined {
	return SETTINGS_SECTIONS.find((section) => section.id === id);
}

export interface SettingsTabVisibilityContext {
	isMac: boolean;
	isWindows: boolean;
}

/** 标签可见性：平台维度的过滤规则集中在此，便于测试与复用。 */
export function filterVisibleSettingsTabs(
	tabs: readonly SettingsTabRegistration[],
	{ isMac, isWindows }: SettingsTabVisibilityContext,
): readonly SettingsTabRegistration[] {
	return tabs.filter((tab) => (!tab.macOnly || isMac) && (!tab.windowsOnly || isWindows));
}
