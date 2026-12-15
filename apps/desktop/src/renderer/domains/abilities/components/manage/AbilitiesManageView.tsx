import type { ManageableSkillInfo } from "@preload/api";
import { TabBar, type TabBarItem } from "@shared/components/ui/tab-bar";
import { Button } from "@tengen-agent/ui";
import { motion } from "motion/react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ProjectMcpModel } from "../../hooks/useProjectMcpModel";
import type { SkillManageModel } from "../../hooks/useSkillManageModel";
import type { AbilitiesModel, McpAbility, PluginAbility } from "../../types";
import { AbilityMcpDialogs } from "../AbilityMcpDialogs";
import { AddAbilityMenu } from "../AddAbilityMenu";
import { McpManageView } from "./McpManageView";
import { PluginManageView } from "./PluginManageView";
import type { ProjectScopeOption } from "./ProjectScopeSelector";
import { SkillManageView } from "./SkillManageView";
import { SubagentManagement } from "./subagents/SubagentManagement";

export type AbilitiesManageTab = "skills" | "plugins" | "mcp" | "subagents";

const easeOut = [0.22, 1, 0.36, 1] as const;

export interface AbilitiesManageViewProps {
	readonly tab: AbilitiesManageTab;
	readonly onTabChange: (tab: AbilitiesManageTab) => void;
	readonly model: AbilitiesModel;
	readonly skillModel: SkillManageModel;
	readonly projectMcp: ProjectMcpModel;
	readonly installedPlugins: readonly PluginAbility[];
	readonly installedMcps: readonly McpAbility[];
	readonly projects: readonly ProjectScopeOption[];
	readonly selectedProjectCwd: string | undefined;
	readonly onSelectProject: (cwd: string | undefined) => void;
	readonly onBackToHome: () => void;
	readonly onRefreshAll: () => void;
	readonly onOpenAbilityDetail: (id: string) => void;
	readonly onOpenSkillDetail?: (skill: ManageableSkillInfo) => void;
}

export function AbilitiesManageView({
	tab,
	onTabChange,
	model,
	skillModel,
	projectMcp,
	installedPlugins,
	installedMcps,
	projects,
	selectedProjectCwd,
	onSelectProject,
	onBackToHome,
	onRefreshAll,
	onOpenAbilityDetail,
	onOpenSkillDetail,
}: AbilitiesManageViewProps): JSX.Element {
	const { t } = useTranslation("abilities");
	const skillFileInputRef = useRef<HTMLInputElement>(null);
	const pluginFileInputRef = useRef<HTMLInputElement>(null);

	const mcpCount = selectedProjectCwd
		? installedMcps.length + Object.keys(projectMcp.config.mcpServers).length
		: installedMcps.length;

	const tabItems: TabBarItem<AbilitiesManageTab>[] = [
		{
			key: "skills",
			label: `${t("manage.tabs.skills")} (${skillModel.counts.all})`,
			icon: "icon-[solar--book-2-linear]",
		},
		{
			key: "plugins",
			label: `${t("manage.tabs.plugins")} (${installedPlugins.length})`,
			icon: "icon-[solar--widget-linear]",
		},
		{
			key: "mcp",
			label: `${t("manage.tabs.mcp")} (${mcpCount})`,
			icon: "icon-[solar--plug-circle-linear]",
		},
		{
			key: "subagents",
			label: t("manage.tabs.subagents"),
			icon: "icon-[solar--users-group-rounded-linear]",
		},
	];

	return (
		<div className="relative flex h-full w-full flex-1 flex-col overflow-hidden">
			<input
				ref={skillFileInputRef}
				type="file"
				accept=".zip,.tar.gz,.tgz,application/zip,application/gzip,application/x-gzip"
				className="hidden"
				onChange={(event) => {
					const file = event.target.files?.[0];
					event.target.value = "";
					if (file) {
						model.importSkillArchive(file);
						void skillModel.refresh();
					}
				}}
			/>
			<input
				ref={pluginFileInputRef}
				type="file"
				accept=".tengenpkg,application/vnd.tengen.plugin+zip,.zip,application/zip"
				className="hidden"
				onChange={(event) => {
					const file = event.target.files?.[0];
					event.target.value = "";
					if (file) model.importPluginArchive(file);
				}}
			/>

			<div className="relative shrink-0 px-8 pb-4">
				<motion.div
					className="mx-auto flex w-full max-w-4xl flex-col gap-4"
					initial={{ opacity: 0, y: -8 }}
					animate={{ opacity: 1, y: 0 }}
					transition={{ duration: 0.4, ease: easeOut }}
				>
					<div className="flex items-end justify-between gap-4">
						<div className="flex min-w-0 items-center gap-3">
							<Button variant="ghost" size="sm" onClick={onBackToHome} className="h-8 gap-1.5 px-2.5 text-[12px]">
								<span className="icon-[solar--arrow-left-linear] h-3.5 w-3.5" />
								{t("manage.backToHome")}
							</Button>
							<h1 className="truncate bg-gradient-to-br from-foreground via-foreground to-foreground/70 bg-clip-text text-[22px] font-bold leading-tight tracking-tight text-transparent">
								{t("manage.title")}
							</h1>
						</div>
						{tab !== "subagents" && (
							<div className="flex shrink-0 items-center gap-2">
								<Button
									variant="ghost"
									size="icon-sm"
									disabled={model.refreshing || skillModel.loading}
									onClick={onRefreshAll}
									aria-label={t("actions.refresh")}
									title={t("actions.refresh")}
								>
									<span
										className={`icon-[solar--refresh-linear] h-3.5 w-3.5 ${model.refreshing || skillModel.loading ? "animate-spin" : ""}`}
									/>
								</Button>
								<AddAbilityMenu
									importing={model.importing}
									onImportSkill={() => skillFileInputRef.current?.click()}
									onImportPlugin={() => pluginFileInputRef.current?.click()}
									onAddMcp={() => {
										onTabChange("mcp");
										model.startAddManualMcp();
									}}
								/>
							</div>
						)}
					</div>

					<div className="min-w-0 overflow-x-auto">
						<TabBar items={tabItems} value={tab} onChange={onTabChange} />
					</div>
				</motion.div>
			</div>

			<div className="flex-1 overflow-y-auto px-8 pt-2 pb-8 [scrollbar-gutter:stable]">
				<div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
					{tab === "skills" && (
						<SkillManageView
							model={skillModel}
							projects={projects}
							onSelectProject={onSelectProject}
							onImportSkill={() => skillFileInputRef.current?.click()}
							onOpenHome={onBackToHome}
							onOpenPluginsTab={() => onTabChange("plugins")}
							onOpenSkillDetail={onOpenSkillDetail}
						/>
					)}
					{tab === "plugins" && (
						<PluginManageView
							plugins={installedPlugins}
							model={model}
							onOpenDetail={(item) => onOpenAbilityDetail(item.id)}
							onImportPlugin={() => pluginFileInputRef.current?.click()}
							onOpenHome={onBackToHome}
						/>
					)}
					{tab === "subagents" && <SubagentManagement />}
					{tab === "mcp" && (
						<McpManageView
							globalMcpItems={installedMcps}
							model={model}
							projectMcp={projectMcp}
							projects={projects}
							selectedProjectCwd={selectedProjectCwd}
							onSelectProject={onSelectProject}
							onOpenDetail={(item) => onOpenAbilityDetail(item.id)}
							onOpenHome={onBackToHome}
						/>
					)}
				</div>
			</div>

			<AbilityMcpDialogs mcp={model.mcp} />
		</div>
	);
}
