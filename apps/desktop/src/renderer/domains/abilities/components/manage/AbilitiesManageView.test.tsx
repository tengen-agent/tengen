// @vitest-environment jsdom
import type { ManageableSkillInfo, McpConfigData } from "@preload/api";
import { i18n, initI18n } from "@shared/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ProjectMcpModel } from "../../hooks/useProjectMcpModel";
import type { SkillManageModel } from "../../hooks/useSkillManageModel";
import type { AbilitiesModel, McpAbility, PluginAbility } from "../../types";
import { AbilitiesPageView } from "../AbilitiesPageView";
import { AbilitiesManageView, type AbilitiesManageTab } from "./AbilitiesManageView";

vi.mock("@shared/tour", () => ({ CapabilitiesTour: () => null }));
vi.mock("../AbilitiesBanner", () => ({ AbilitiesBanner: () => null }));
vi.mock("../AbilityMcpDialogs", () => ({ AbilityMcpDialogs: () => null }));

function createMinimalAbilitiesModel(overrides: Partial<AbilitiesModel> = {}): AbilitiesModel {
	return {
		scope: "discover",
		setScope: () => {},
		searchQuery: "",
		setSearchQuery: () => {},
		filter: { types: [], provenance: "all" },
		setFilter: () => {},
		typeCounts: { skill: 0, mcp: 0, plugin: 0, bundle: 0 },
		items: [],
		totalItems: 0,
		hasMore: false,
		loadMore: () => {},
		groups: [],
		allItems: [],
		bannerIcons: [],
		loading: false,
		refreshing: false,
		errors: [],
		detailErrors: [],
		importing: false,
		mcp: {} as AbilitiesModel["mcp"],
		findById: () => null,
		refresh: () => {},
		refreshLocalInstallState: async () => {},
		install: () => {},
		installBundleMembers: () => {},
		uninstall: () => {},
		toggle: () => {},
		setup: () => {},
		configure: () => {},
		edit: () => {},
		revokeAuthorization: () => {},
		setPluginPermission: () => {},
		applyPluginSetup: async () => {},
		setPluginCommand: () => {},
		reloadPlugin: () => {},
		uninstallBundleMembers: () => {},
		importSkillArchive: () => {},
		importPluginArchive: () => {},
		startAddManualMcp: () => {},
		permissionPromptSlug: null,
		pendingPluginSetup: null,
		dismissPermissionPrompt: () => {},
		setupPromptId: null,
		dismissSetupPrompt: () => {},
		marketplaceSources: [],
		marketplaceCatalog: { sources: [], snapshots: {}, errors: {} } as unknown as AbilitiesModel["marketplaceCatalog"],
		addMarketplaceSource: async () => {},
		updateMarketplaceSource: async () => {},
		removeMarketplaceSource: async () => {},
		clearMarketplaceSourceCredential: async () => {},
		refreshMarketplaceSource: async () => {},
		...overrides,
	};
}

function createSkill(overrides: Partial<ManageableSkillInfo>): ManageableSkillInfo {
	return {
		key: "agents-user:design-taste-frontend",
		name: "design-taste-frontend",
		description: "Frontend design skill",
		source: "agents-user",
		scopeBucket: "agents-user",
		type: "skill",
		filePath: "/home/.agents/skills/design-taste-frontend/SKILL.md",
		globalEnabled: false,
		projectOverride: true,
		effectiveEnabled: true,
		overrideProjects: [{ projectKey: "/work/server-data-center", enabled: true }],
		canToggle: true,
		canUninstall: false,
		...overrides,
	};
}

function createPlugin(overrides: Partial<PluginAbility>): PluginAbility {
	return {
		type: "plugin",
		id: "local:local:plugin:demo-plugin",
		slug: "demo-plugin",
		catalogSource: { kind: "local", id: "local" },
		title: "Demo Plugin",
		description: "A test plugin",
		category: "",
		tags: [],
		author: "test",
		license: "MIT",
		version: "1.0.0",
		localVersion: "1.0.0",
		installed: true,
		enabled: true,
		readonly: false,
		needsUpdate: false,
		setupRequired: false,
		busy: false,
		downloadCount: 0,
		isCustom: false,
		isBuiltin: false,
		fromMarket: false,
		searchTerms: ["demo-plugin"],
		plugin: {
			id: "demo-plugin",
			name: "Demo Plugin",
			description: "A test plugin",
			source: "market",
			enabled: true,
			required: false,
		} as unknown as PluginAbility["plugin"],
		permissions: [],
		grantedPermissions: [],
		commands: [],
		grantedCommands: [],
		...overrides,
	};
}

function createMcp(overrides: Partial<McpAbility>): McpAbility {
	return {
		type: "mcp",
		id: "local:local:mcp:github",
		slug: "github",
		serverName: "github",
		catalogSource: { kind: "local", id: "local" },
		title: "GitHub MCP",
		description: "Global GitHub MCP",
		category: "",
		tags: [],
		author: "",
		license: "",
		version: "1.0.0",
		installed: true,
		enabled: true,
		readonly: false,
		needsUpdate: false,
		setupRequired: false,
		busy: false,
		downloadCount: 0,
		isCustom: true,
		isBuiltin: false,
		fromMarket: false,
		searchTerms: ["github"],
		usesOAuth: false,
		authorized: false,
		canConfigure: false,
		canEdit: true,
		...overrides,
	};
}

function AbilitiesFlowHarness({
	initialRoute = "home",
	initialTab = "skills",
}: {
	readonly initialRoute?: "home" | "manage";
	readonly initialTab?: AbilitiesManageTab;
}) {
	const [route, setRoute] = useState<"home" | "manage">(initialRoute);
	const [tab, setTab] = useState<AbilitiesManageTab>(initialTab);
	const [selectedProjectCwd, setSelectedProjectCwd] = useState<string | undefined>("/work/server-data-center");
	const [skill, setSkill] = useState<ManageableSkillInfo>(() => createSkill({}));
	const [plugins, setPlugins] = useState<PluginAbility[]>(() => [
		createPlugin({ slug: "custom-plugin", title: "Custom Plugin", enabled: true }),
		createPlugin({
			id: "builtin:builtin:plugin:optional-sys",
			slug: "optional-sys",
			title: "Optional System",
			isBuiltin: true,
			readonly: true,
			enabled: true,
			plugin: {
				id: "optional-sys",
				source: "system",
				enabled: true,
				required: false,
			} as unknown as PluginAbility["plugin"],
		}),
		createPlugin({
			id: "builtin:builtin:plugin:core-sys",
			slug: "core-sys",
			title: "Core System",
			isBuiltin: true,
			readonly: true,
			enabled: true,
			plugin: {
				id: "core-sys",
				source: "system",
				enabled: true,
				required: true,
			} as unknown as PluginAbility["plugin"],
		}),
	]);
	const [projectMcpConfig, setProjectMcpConfig] = useState<McpConfigData>({
		mcpServers: {
			docs: { type: "stdio", command: "npx", args: ["-y", "docs-mcp"], disabled: false },
		},
	});

	const abilitiesModel = createMinimalAbilitiesModel({
		toggle: (item) => {
			if (item.type !== "plugin") return;
			setPlugins((current) =>
				current.map((entry) => (entry.id === item.id ? { ...entry, enabled: !entry.enabled } : entry)),
			);
		},
	});

	const skillModel: SkillManageModel = {
		selectedProjectCwd,
		scopeFilter: "all",
		setScopeFilter: () => {},
		searchQuery: "",
		setSearchQuery: () => {},
		skills: [skill],
		groups: [{ id: "agents-user", items: [skill] }],
		counts: { all: 1, global: 1, project: 0, pluginHidden: 2 },
		loading: false,
		busyKeys: new Set(),
		error: null,
		refresh: async () => {},
		toggleSkill: async (_target, nextEnabled) => {
			setSkill((current) => {
				if (selectedProjectCwd) {
					const nextOverride = nextEnabled === current.globalEnabled ? undefined : nextEnabled;
					return {
						...current,
						projectOverride: nextOverride,
						effectiveEnabled: nextOverride ?? current.globalEnabled,
					};
				}
				return {
					...current,
					globalEnabled: nextEnabled,
					effectiveEnabled: current.projectOverride ?? nextEnabled,
				};
			});
		},
		resetProjectOverride: async () => {
			setSkill((current) => ({
				...current,
				projectOverride: undefined,
				effectiveEnabled: current.globalEnabled,
			}));
		},
		uninstallSkill: async () => {},
	};

	const projectMcp: ProjectMcpModel = {
		projectCwd: selectedProjectCwd,
		config: projectMcpConfig,
		compat: { mcpServers: { legacy: { type: "http", url: "https://example.test/mcp" } } },
		editable: true,
		loading: false,
		saving: false,
		error: null,
		refresh: async () => {},
		toggleServer: async (name, enabled) => {
			setProjectMcpConfig((current) => ({
				mcpServers: {
					...current.mcpServers,
					[name]: { ...current.mcpServers[name], disabled: !enabled },
				},
			}));
		},
		upsertServer: async () => {},
		removeServer: async () => {},
	};

	if (route === "home") {
		return <AbilitiesPageView model={abilitiesModel} onOpenManage={() => setRoute("manage")} />;
	}

	return (
		<AbilitiesManageView
			tab={tab}
			onTabChange={setTab}
			model={abilitiesModel}
			skillModel={skillModel}
			projectMcp={projectMcp}
			installedPlugins={plugins}
			installedMcps={[createMcp({})]}
			projects={[{ cwd: "/work/server-data-center", label: "server-data-center" }]}
			selectedProjectCwd={selectedProjectCwd}
			onSelectProject={setSelectedProjectCwd}
			onBackToHome={() => setRoute("home")}
			onRefreshAll={() => {}}
			onOpenAbilityDetail={() => {}}
		/>
	);
}

function renderWithI18n(ui: JSX.Element) {
	return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);
}

describe("Abilities home & management workflow", () => {
	beforeAll(() => {
		initI18n();
	});

	afterEach(() => {
		cleanup();
	});

	it("opens the subagent management shell without waiting for configuration", () => {
		renderWithI18n(<AbilitiesFlowHarness initialRoute="manage" />);
		fireEvent.click(screen.getByText(i18n.t("abilities:manage.tabs.subagents")));
		expect(screen.getByRole("searchbox", { name: i18n.t("abilities:manage.subagents.search") })).toBeTruthy();
		expect(screen.getByText(i18n.t("abilities:manage.subagents.loading"))).toBeTruthy();
	});

	it("switches between Abilities home and manage page via topbar buttons", () => {
		renderWithI18n(<AbilitiesFlowHarness initialRoute="home" />);

		fireEvent.click(screen.getByRole("button", { name: i18n.t("abilities:manage.entryButton") }));
		expect(screen.getByRole("heading", { name: i18n.t("abilities:manage.title") })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: i18n.t("abilities:manage.backToHome") }));
		expect(screen.getByRole("button", { name: i18n.t("abilities:manage.entryButton") })).toBeTruthy();
	});

	it("supports project override toggle and reset-to-global for ~/.agents/skills while keeping plugin skills grouped in plugins tab", () => {
		renderWithI18n(<AbilitiesFlowHarness initialRoute="manage" initialTab="skills" />);

		expect(screen.getByText(i18n.t("abilities:manage.skills.overrideEnabled"))).toBeTruthy();
		expect(screen.getByText(i18n.t("abilities:manage.skills.pluginBundledNotice", { count: 2 }))).toBeTruthy();

		const skillSwitch = screen.getByRole("switch", {
			name: i18n.t("abilities:manage.skills.toggleAria", { name: "design-taste-frontend" }),
		});
		expect(skillSwitch.getAttribute("aria-checked")).toBe("true");

		fireEvent.click(screen.getByRole("button", { name: i18n.t("abilities:manage.skills.resetToGlobal") }));
		expect(skillSwitch.getAttribute("aria-checked")).toBe("false");
		expect(screen.queryByText(i18n.t("abilities:manage.skills.overrideEnabled"))).toBeNull();

		fireEvent.click(skillSwitch);
		expect(skillSwitch.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByText(i18n.t("abilities:manage.skills.overrideEnabled"))).toBeTruthy();
	});

	it("allows toggling user and non-required builtin plugins while keeping required system plugin locked", () => {
		renderWithI18n(<AbilitiesFlowHarness initialRoute="manage" initialTab="plugins" />);

		const customSwitch = screen.getByRole("switch", {
			name: i18n.t("abilities:manage.plugins.toggleAria", { name: "Custom Plugin" }),
		});
		expect(customSwitch.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(customSwitch);
		expect(customSwitch.getAttribute("aria-checked")).toBe("false");

		const optionalSystemSwitch = screen.getByRole("switch", {
			name: i18n.t("abilities:manage.plugins.toggleAria", { name: "Optional System" }),
		});
		expect(optionalSystemSwitch.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(optionalSystemSwitch);
		expect(optionalSystemSwitch.getAttribute("aria-checked")).toBe("false");

		const coreSwitch = screen.getByRole("switch", {
			name: i18n.t("abilities:manage.plugins.toggleAria", { name: "Core System" }),
		});
		expect((coreSwitch as HTMLButtonElement).disabled).toBe(true);
	});

	it("displays project-level and global MCP servers and toggles editable project MCP while keeping .mcp.json read-only", () => {
		renderWithI18n(<AbilitiesFlowHarness initialRoute="manage" initialTab="mcp" />);

		expect(screen.getByText("docs")).toBeTruthy();
		expect(screen.getByText("legacy")).toBeTruthy();
		expect(screen.getByText("GitHub MCP")).toBeTruthy();

		const docsSwitch = screen.getByRole("switch", {
			name: i18n.t("abilities:manage.mcp.toggleAria", { name: "docs" }),
		});
		expect(docsSwitch.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(docsSwitch);
		expect(docsSwitch.getAttribute("aria-checked")).toBe("false");

		const legacySwitch = screen.getByRole("switch", {
			name: i18n.t("abilities:manage.mcp.toggleAria", { name: "legacy" }),
		});
		expect((legacySwitch as HTMLButtonElement).disabled).toBe(true);
	});
});
