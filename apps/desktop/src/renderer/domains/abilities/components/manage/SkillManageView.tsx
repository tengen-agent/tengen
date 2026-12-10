import type { ManageableSkillInfo } from "@preload/api";
import { SegmentedControl } from "@tengen-agent/theme-ui/shared";
import { Button, cn, INPUT_FILL_CLASS, Input } from "@tengen-agent/ui";
import { Switch } from "@shared/components/ui/switch";
import { getSkillDisplayDescription, getSkillDisplayName } from "@tengen-agent/capability-sdk";
import { useTranslation } from "react-i18next";
import type { SkillManageModel } from "../../hooks/useSkillManageModel";
import type { SkillManageGroupId, SkillManageScopeFilter } from "../../lib/skill-manage-groups";
import { ProjectScopeSelector, type ProjectScopeOption } from "./ProjectScopeSelector";

export interface SkillManageViewProps {
	readonly model: SkillManageModel;
	readonly projects: readonly ProjectScopeOption[];
	readonly onSelectProject: (cwd: string | undefined) => void;
	readonly onImportSkill: () => void;
	readonly onOpenHome: () => void;
	readonly onOpenPluginsTab: () => void;
	readonly onOpenSkillDetail?: (skill: ManageableSkillInfo) => void;
}

const GROUP_PATH_HINT: Partial<Record<SkillManageGroupId, string>> = {
	managed: "~/.tengen/skills",
	"agents-user": "~/.agents/skills",
	user: "~/.tengen/agent/skills",
};

export function SkillManageView({
	model,
	projects,
	onSelectProject,
	onImportSkill,
	onOpenHome,
	onOpenPluginsTab,
	onOpenSkillDetail,
}: SkillManageViewProps): JSX.Element {
	const { t } = useTranslation("abilities");
	const isProjectContext = Boolean(model.selectedProjectCwd);
	const scopeItems: Array<{ key: SkillManageScopeFilter; label: string }> = [
		{ key: "all", label: `${t("manage.skills.scopeAll")} ${model.counts.all}` },
		{ key: "global", label: `${t("manage.skills.scopeGlobal")} ${model.counts.global}` },
		...(isProjectContext
			? [{ key: "project" as const, label: `${t("manage.skills.scopeProject")} ${model.counts.project}` }]
			: []),
	];

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
					<SegmentedControl items={scopeItems} value={model.scopeFilter} onChange={model.setScopeFilter} />
					<div className="relative min-w-44 flex-1 max-w-64">
						<span className="icon-[solar--magnifer-linear] absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/40" />
						<Input
							type="text"
							placeholder={t("manage.skills.searchPlaceholder")}
							value={model.searchQuery}
							onChange={(event) => model.setSearchQuery(event.target.value)}
							className={cn(INPUT_FILL_CLASS, "h-8 pl-8 pr-3 text-[12px]")}
						/>
					</div>
				</div>
				<div className="flex items-center gap-2">
					<ProjectScopeSelector
						value={model.selectedProjectCwd}
						projects={projects}
						onChange={onSelectProject}
						ariaLabel={t("manage.skills.projectSelectorAria")}
					/>
					<Button variant="outline" size="sm" onClick={onImportSkill}>
						<span className="icon-[solar--upload-linear] h-3.5 w-3.5" />
						{t("manage.skills.importArchive")}
					</Button>
				</div>
			</div>

			{isProjectContext ? (
				<div className="flex items-center gap-2 rounded-lg border border-border/40 bg-card/30 px-3 py-2 text-[12px] text-muted-foreground">
					<span className="icon-[solar--info-circle-linear] h-3.5 w-3.5 shrink-0 text-primary" />
					<span>{t("manage.skills.projectHint")}</span>
				</div>
			) : (
				<div className="flex items-center gap-2 rounded-lg border border-border/40 bg-card/30 px-3 py-2 text-[12px] text-muted-foreground">
					<span className="icon-[solar--global-linear] h-3.5 w-3.5 shrink-0 text-primary" />
					<span>{t("manage.skills.globalHint")}</span>
				</div>
			)}

			{model.error && (
				<div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
					<span className="icon-[solar--danger-circle-linear] mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{model.error}</span>
				</div>
			)}

			{model.loading ? (
				<div className="flex min-h-48 flex-col items-center justify-center gap-2 text-muted-foreground/60">
					<span className="icon-[solar--refresh-linear] h-7 w-7 animate-spin" />
					<span className="text-[12px]">{t("loading")}</span>
				</div>
			) : model.groups.length === 0 ? (
				<div className="flex min-h-48 flex-col items-center justify-center gap-3 rounded-xl border border-border/50 bg-card/30 p-6 text-center">
					<span className="icon-[solar--book-2-linear] h-9 w-9 text-muted-foreground/50" />
					<div>
						<p className="text-[13px] font-semibold text-foreground">
							{model.searchQuery ? t("empty.noMatch") : t("manage.skills.emptyTitle")}
						</p>
						<p className="mt-1 text-[11px] text-muted-foreground/60">
							{model.searchQuery ? t("empty.noMatchHint") : t("manage.skills.emptyHint")}
						</p>
					</div>
					{!model.searchQuery && (
						<Button variant="secondary" size="sm" onClick={onOpenHome}>
							<span className="icon-[solar--compass-linear] h-3.5 w-3.5" />
							{t("manage.actions.exploreMarket")}
						</Button>
					)}
				</div>
			) : (
				<div className="flex flex-col gap-6">
					{model.groups.map((group) => (
						<section key={group.id} className="flex flex-col gap-2">
							<div className="flex items-center justify-between gap-2 px-0.5">
								<div className="flex items-baseline gap-2 min-w-0">
									<h2 className="text-[12px] font-semibold text-foreground/90">
										{t(`manage.skills.group.${group.id}`)}
									</h2>
									{GROUP_PATH_HINT[group.id] && (
										<code className="truncate font-mono text-[11px] text-muted-foreground/55">
											{GROUP_PATH_HINT[group.id]}
										</code>
									)}
								</div>
								<span className="rounded-full bg-muted/70 px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
									{group.items.length}
								</span>
							</div>

							<div className="flex flex-col gap-2">
								{group.items.map((skill) => {
									const displayName = getSkillDisplayName(skill);
									const description = getSkillDisplayDescription(skill);
									const busy = model.busyKeys.has(skill.key);
									const hasProjectOverride = isProjectContext && skill.projectOverride !== undefined;
									const overrideCount = skill.overrideProjects.length;

									return (
										<div
											key={skill.key}
											className="flex items-center justify-between gap-3 rounded-xl border border-border/50 bg-card/40 px-3.5 py-3 transition-colors duration-200 hover:border-primary/30 hover:bg-card/60"
										>
											<div className="flex min-w-0 flex-1 items-start gap-3">
												<div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/40 bg-muted/50 text-muted-foreground">
													<span className="icon-[solar--book-2-linear] h-4 w-4" />
												</div>
												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-1.5">
														{onOpenSkillDetail ? (
															<button
																type="button"
																onClick={() => onOpenSkillDetail(skill)}
																className="truncate text-left text-[13px] font-semibold text-foreground transition-colors hover:text-primary"
															>
																{displayName}
															</button>
														) : (
															<span className="truncate text-[13px] font-semibold text-foreground">{displayName}</span>
														)}

														<span className="rounded-full bg-accent/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
															{t(`manage.skills.sourceBadge.${skill.scopeBucket}`)}
														</span>

														{hasProjectOverride && (
															<span
																className={cn(
																	"rounded-full px-2 py-0.5 text-[10px] font-medium",
																	skill.projectOverride
																		? "bg-emerald-500/15 text-emerald-400"
																		: "bg-amber-500/15 text-amber-400",
																)}
															>
																{skill.projectOverride
																	? t("manage.skills.overrideEnabled")
																	: t("manage.skills.overrideDisabled")}
															</span>
														)}

														{!isProjectContext && overrideCount > 0 && (
															<span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
																{t("manage.skills.projectOverrideCount", { count: overrideCount })}
															</span>
														)}
													</div>
													<p className="mt-0.5 line-clamp-1 text-[12px] text-muted-foreground/75">
														{description || t("card.noDescription")}
													</p>
												</div>
											</div>

											<div className="flex shrink-0 items-center gap-2">
												{hasProjectOverride && (
													<Button
														variant="ghost"
														size="sm"
														disabled={busy}
														onClick={() => void model.resetProjectOverride(skill)}
														className="h-7 px-2 text-[11px] text-muted-foreground"
													>
														{t("manage.skills.resetToGlobal")}
													</Button>
												)}
												{skill.canUninstall && (
													<Button
														variant="ghost"
														size="icon-xs"
														disabled={busy}
														aria-label={t("actions.remove")}
														title={t("actions.remove")}
														onClick={() => void model.uninstallSkill(skill)}
														className="text-muted-foreground hover:text-destructive"
													>
														<span className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" />
													</Button>
												)}
												<Switch
													aria-label={t("manage.skills.toggleAria", { name: displayName })}
													checked={isProjectContext ? skill.effectiveEnabled : skill.globalEnabled}
													disabled={busy || !skill.canToggle}
													onCheckedChange={(checked) => void model.toggleSkill(skill, checked)}
												/>
											</div>
										</div>
									);
								})}
							</div>
						</section>
					))}
				</div>
			)}

			{model.counts.pluginHidden > 0 && (
				<div className="flex items-center justify-between gap-3 rounded-xl border border-border/40 bg-card/25 px-3.5 py-2.5 text-[12px] text-muted-foreground">
					<span>{t("manage.skills.pluginBundledNotice", { count: model.counts.pluginHidden })}</span>
					<Button variant="ghost" size="sm" onClick={onOpenPluginsTab} className="h-7 shrink-0 text-[12px]">
						{t("manage.skills.goToPlugins")}
					</Button>
				</div>
			)}
		</div>
	);
}
