import type { McpServerConfigData } from "@preload/api";
import { Switch } from "@shared/components/ui/switch";
import { Button, cn, INPUT_FILL_CLASS, Input } from "@tengen-agent/ui";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteMcpServer } from "@/shared/mcp-server-kind";
import type { ProjectMcpModel } from "../../hooks/useProjectMcpModel";
import type { AbilitiesModel, McpAbility } from "../../types";
import { AbilityIcon } from "../AbilityIcon";
import { ProjectMcpDialog } from "./ProjectMcpDialog";
import { type ProjectScopeOption, ProjectScopeSelector } from "./ProjectScopeSelector";

export interface McpManageViewProps {
	readonly globalMcpItems: readonly McpAbility[];
	readonly model: AbilitiesModel;
	readonly projectMcp: ProjectMcpModel;
	readonly projects: readonly ProjectScopeOption[];
	readonly selectedProjectCwd: string | undefined;
	readonly onSelectProject: (cwd: string | undefined) => void;
	readonly onOpenDetail: (item: McpAbility) => void;
	readonly onOpenHome: () => void;
}

function summarizeServerEndpoint(server: McpServerConfigData): string {
	if (isRemoteMcpServer(server)) return server.url;
	return [server.command, ...(server.args ?? [])].join(" ").trim();
}

export function McpManageView({
	globalMcpItems,
	model,
	projectMcp,
	projects,
	selectedProjectCwd,
	onSelectProject,
	onOpenDetail,
	onOpenHome,
}: McpManageViewProps): JSX.Element {
	const { t } = useTranslation("abilities");
	const [searchQuery, setSearchQuery] = useState("");
	const [projectDialogOpen, setProjectDialogOpen] = useState(false);
	const [editingProjectEntry, setEditingProjectEntry] = useState<{
		name: string;
		server: McpServerConfigData;
	} | null>(null);

	const isProjectContext = Boolean(selectedProjectCwd);
	const selectedProject = selectedProjectCwd
		? projects.find((project) => project.cwd === selectedProjectCwd)
		: undefined;
	const needle = searchQuery.trim().toLowerCase();

	const projectEntries = useMemo(() => {
		const writable = Object.entries(projectMcp.config.mcpServers).map(([name, server]) => ({
			name,
			server,
			readOnly: false,
		}));
		const writableNames = new Set(writable.map((entry) => entry.name));
		const compat = Object.entries(projectMcp.compat.mcpServers)
			.filter(([name]) => !writableNames.has(name))
			.map(([name, server]) => ({
				name,
				server,
				readOnly: true,
			}));
		return [...writable, ...compat]
			.filter((entry) => {
				if (!needle) return true;
				return (
					entry.name.toLowerCase().includes(needle) ||
					summarizeServerEndpoint(entry.server).toLowerCase().includes(needle)
				);
			})
			.sort((a, b) => a.name.localeCompare(b.name));
	}, [needle, projectMcp.compat.mcpServers, projectMcp.config.mcpServers]);

	const projectServerNameSet = useMemo(
		() =>
			new Set([
				...Object.keys(projectMcp.config.mcpServers),
				...Object.keys(projectMcp.compat.mcpServers),
			]),
		[projectMcp.compat.mcpServers, projectMcp.config.mcpServers],
	);

	const filteredGlobalItems = useMemo(() => {
		return globalMcpItems
			.filter((item) => {
				if (!needle) return true;
				return (
					item.title.toLowerCase().includes(needle) ||
					item.serverName.toLowerCase().includes(needle) ||
					item.description.toLowerCase().includes(needle)
				);
			})
			.sort((a, b) => a.title.localeCompare(b.title));
	}, [globalMcpItems, needle]);

	const handleAddMcp = (): void => {
		if (isProjectContext && projectMcp.editable) {
			setEditingProjectEntry(null);
			setProjectDialogOpen(true);
			return;
		}
		model.startAddManualMcp();
	};

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="relative min-w-44 flex-1 max-w-64">
					<span className="icon-[solar--magnifer-linear] absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/40" />
					<Input
						type="text"
						placeholder={t("manage.mcp.searchPlaceholder")}
						value={searchQuery}
						onChange={(event) => setSearchQuery(event.target.value)}
						className={cn(INPUT_FILL_CLASS, "h-8 pl-8 pr-3 text-[12px]")}
					/>
				</div>
				<div className="flex items-center gap-2">
					<ProjectScopeSelector
						value={selectedProjectCwd}
						projects={projects}
						onChange={onSelectProject}
						ariaLabel={t("manage.mcp.projectSelectorAria")}
					/>
					<Button
						variant="outline"
						size="sm"
						disabled={isProjectContext && !projectMcp.editable}
						onClick={handleAddMcp}
					>
						<span className="icon-[solar--add-circle-linear] h-3.5 w-3.5" />
						{isProjectContext ? t("manage.mcp.addProjectMcp") : t("manage.mcp.addGlobalMcp")}
					</Button>
				</div>
			</div>

			{projectMcp.error && (
				<div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
					<span className="icon-[solar--danger-circle-linear] mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{projectMcp.error}</span>
				</div>
			)}

			{isProjectContext && !projectMcp.editable && projectMcp.reason === "remote" && (
				<div className="flex items-center gap-2 rounded-lg border border-border/40 bg-card/30 px-3 py-2 text-[12px] text-muted-foreground">
					<span className="icon-[solar--info-circle-linear] h-3.5 w-3.5 shrink-0 text-amber-400" />
					<span>{t("manage.mcp.remoteReadonlyHint")}</span>
				</div>
			)}

			{isProjectContext && (
				<section className="flex flex-col gap-2">
					<div className="flex items-center justify-between gap-2 px-0.5">
						<div className="flex items-baseline gap-2 min-w-0">
							<h2 className="text-[12px] font-semibold text-foreground/90">
								{t("manage.mcp.projectSectionTitle")}
							</h2>
							<code className="truncate font-mono text-[11px] text-muted-foreground/55">.tengen/mcp.json</code>
						</div>
						<span className="rounded-full bg-muted/70 px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
							{projectEntries.length}
						</span>
					</div>

					{projectMcp.loading ? (
						<div className="flex min-h-24 items-center justify-center gap-2 rounded-xl border border-border/40 bg-card/30 text-[12px] text-muted-foreground/60">
							<span className="icon-[solar--refresh-linear] h-4 w-4 animate-spin" />
							<span>{t("loading")}</span>
						</div>
					) : projectEntries.length === 0 ? (
						<div className="flex items-center justify-between gap-3 rounded-xl border border-border/40 bg-card/25 px-4 py-3 text-[12px] text-muted-foreground">
							<span>{t("manage.mcp.projectEmpty")}</span>
							{projectMcp.editable && (
								<Button variant="secondary" size="sm" onClick={handleAddMcp} className="h-7 shrink-0 text-[11px]">
									{t("manage.mcp.addProjectMcp")}
								</Button>
							)}
						</div>
					) : (
						<div className="flex flex-col gap-2">
							{projectEntries.map(({ name, server, readOnly }) => {
								const enabled = !server.disabled;
								const transport = isRemoteMcpServer(server) ? server.type : "stdio";
								return (
									<div
										key={name}
										className="flex items-center justify-between gap-3 rounded-xl border border-border/50 bg-card/40 px-3.5 py-3 transition-colors duration-200 hover:border-primary/30 hover:bg-card/60"
									>
										<div className="flex min-w-0 flex-1 items-start gap-3">
											<AbilityIcon type="mcp" className="h-8 w-8 rounded-lg" iconClassName="h-4 w-4" />
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-1.5">
													<span className="truncate text-[13px] font-semibold text-foreground">{name}</span>
													<span className="rounded-full bg-accent/60 px-2 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
														{transport}
													</span>
													<span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
														{readOnly ? t("manage.mcp.badgeCompatReadonly") : t("manage.mcp.badgeProject")}
													</span>
													{!enabled && (
														<span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
															{t("status.disabled")}
														</span>
													)}
												</div>
												<p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground/70">
													{summarizeServerEndpoint(server)}
												</p>
											</div>
										</div>
										<div className="flex shrink-0 items-center gap-1.5">
											{!readOnly && projectMcp.editable && (
												<>
													<Button
														variant="ghost"
														size="icon-xs"
														disabled={projectMcp.saving}
														aria-label={t("actions.edit")}
														title={t("actions.edit")}
														onClick={() => {
															setEditingProjectEntry({ name, server });
															setProjectDialogOpen(true);
														}}
														className="text-muted-foreground"
													>
														<span className="icon-[solar--pen-2-linear] h-3.5 w-3.5" />
													</Button>
													<Button
														variant="ghost"
														size="icon-xs"
														disabled={projectMcp.saving}
														aria-label={t("actions.remove")}
														title={t("actions.remove")}
														onClick={() => void projectMcp.removeServer(name)}
														className="text-muted-foreground hover:text-destructive"
													>
														<span className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" />
													</Button>
												</>
											)}
											<Switch
												aria-label={t("manage.mcp.toggleAria", { name })}
												checked={enabled}
												disabled={readOnly || !projectMcp.editable || projectMcp.saving}
												onCheckedChange={(checked) => void projectMcp.toggleServer(name, checked)}
											/>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</section>
			)}

			<section className="flex flex-col gap-2">
				<div className="flex items-center justify-between gap-2 px-0.5">
					<div className="flex items-baseline gap-2 min-w-0">
						<h2 className="text-[12px] font-semibold text-foreground/90">
							{isProjectContext ? t("manage.mcp.inheritedGlobalTitle") : t("manage.mcp.globalSectionTitle")}
						</h2>
						<code className="truncate font-mono text-[11px] text-muted-foreground/55">~/.tengen/agent/mcp.json</code>
					</div>
					<span className="rounded-full bg-muted/70 px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
						{filteredGlobalItems.length}
					</span>
				</div>

				{filteredGlobalItems.length === 0 ? (
					<div className="flex min-h-40 flex-col items-center justify-center gap-3 rounded-xl border border-border/50 bg-card/30 p-6 text-center">
						<span className="icon-[solar--plug-circle-linear] h-9 w-9 text-muted-foreground/50" />
						<div>
							<p className="text-[13px] font-semibold text-foreground">
								{searchQuery ? t("empty.noMatch") : t("manage.mcp.globalEmptyTitle")}
							</p>
							<p className="mt-1 text-[11px] text-muted-foreground/60">
								{searchQuery ? t("empty.noMatchHint") : t("manage.mcp.globalEmptyHint")}
							</p>
						</div>
						{!searchQuery && (
							<div className="flex items-center gap-2">
								<Button variant="secondary" size="sm" onClick={onOpenHome}>
									<span className="icon-[solar--compass-linear] h-3.5 w-3.5" />
									{t("manage.actions.exploreMarket")}
								</Button>
								<Button variant="outline" size="sm" onClick={() => model.startAddManualMcp()}>
									{t("manage.mcp.addGlobalMcp")}
								</Button>
							</div>
						)}
					</div>
				) : (
					<div className="flex flex-col gap-2">
						{filteredGlobalItems.map((item) => {
							const overriddenByProject = isProjectContext && projectServerNameSet.has(item.serverName);
							return (
								<div
									key={item.id}
									className="flex items-center justify-between gap-3 rounded-xl border border-border/50 bg-card/40 px-3.5 py-3 transition-colors duration-200 hover:border-primary/30 hover:bg-card/60"
								>
									<div className="flex min-w-0 flex-1 items-start gap-3">
										<AbilityIcon type="mcp" icon={item.icon} className="h-8 w-8 rounded-lg" iconClassName="h-4 w-4" />
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<button
													type="button"
													onClick={() => onOpenDetail(item)}
													className="truncate text-left text-[13px] font-semibold text-foreground transition-colors hover:text-primary"
												>
													{item.title}
												</button>
												<span className="rounded-full bg-accent/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
													{t("manage.mcp.badgeGlobal")}
												</span>
												{overriddenByProject && (
													<span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-400">
														{t("manage.mcp.overriddenByProject")}
													</span>
												)}
												{item.setupRequired && (
													<span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-400">
														{t("status.setupRequired")}
													</span>
												)}
												{item.usesOAuth && item.authorized && (
													<span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
														{t("manage.mcp.connected")}
													</span>
												)}
												{!item.enabled && (
													<span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
														{t("status.disabled")}
													</span>
												)}
											</div>
											<p className="mt-0.5 line-clamp-1 text-[12px] text-muted-foreground/75">
												{item.description || t("card.noDescription")}
											</p>
										</div>
									</div>

									<div className="flex shrink-0 items-center gap-1.5">
										{item.setupRequired && (
											<Button
												variant="secondary"
												size="sm"
												disabled={item.busy}
												onClick={() => model.setup(item)}
												className="h-7 px-2.5 text-[11px]"
											>
												{item.usesOAuth && !item.authorized ? t("actions.connectAccount") : t("actions.finishSetup")}
											</Button>
										)}
										{item.canEdit && (
											<Button
												variant="ghost"
												size="icon-xs"
												disabled={item.busy}
												aria-label={t("actions.edit")}
												title={t("actions.edit")}
												onClick={() => model.edit(item)}
												className="text-muted-foreground"
											>
												<span className="icon-[solar--pen-2-linear] h-3.5 w-3.5" />
											</Button>
										)}
										<Button
											variant="ghost"
											size="icon-xs"
											disabled={item.busy}
											aria-label={t("actions.remove")}
											title={t("actions.remove")}
											onClick={() => model.uninstall(item)}
											className="text-muted-foreground hover:text-destructive"
										>
											<span className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" />
										</Button>
										<Switch
											aria-label={t("manage.mcp.toggleAria", { name: item.title })}
											checked={item.enabled}
											disabled={item.busy}
											onCheckedChange={() => model.toggle(item)}
										/>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</section>

			{isProjectContext && selectedProject && (
				<ProjectMcpDialog
					open={projectDialogOpen}
					projectLabel={selectedProject.label}
					initialName={editingProjectEntry?.name}
					initialServer={editingProjectEntry?.server}
					saving={projectMcp.saving}
					onOpenChange={setProjectDialogOpen}
					onSubmit={projectMcp.upsertServer}
				/>
			)}
		</div>
	);
}
