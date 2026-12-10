import { SegmentedControl } from "@tengen-agent/theme-ui/shared";
import { Button, cn, INPUT_FILL_CLASS, Input } from "@tengen-agent/ui";
import { Switch } from "@shared/components/ui/switch";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AbilitiesModel, PluginAbility } from "../../types";
import { AbilityIcon } from "../AbilityIcon";

type PluginManageFilter = "all" | "user" | "builtin";

export interface PluginManageViewProps {
	readonly plugins: readonly PluginAbility[];
	readonly model: AbilitiesModel;
	readonly onOpenDetail: (item: PluginAbility) => void;
	readonly onImportPlugin: () => void;
	readonly onOpenHome: () => void;
}

export function PluginManageView({
	plugins,
	model,
	onOpenDetail,
	onImportPlugin,
	onOpenHome,
}: PluginManageViewProps): JSX.Element {
	const { t } = useTranslation("abilities");
	const [filter, setFilter] = useState<PluginManageFilter>("all");
	const [searchQuery, setSearchQuery] = useState("");

	const counts = useMemo(() => {
		let builtin = 0;
		let user = 0;
		for (const item of plugins) {
			if (item.isBuiltin) builtin += 1;
			else user += 1;
		}
		return { all: plugins.length, user, builtin };
	}, [plugins]);

	const filtered = useMemo(() => {
		const needle = searchQuery.trim().toLowerCase();
		return plugins
			.filter((item) => {
				if (filter === "user" && item.isBuiltin) return false;
				if (filter === "builtin" && !item.isBuiltin) return false;
				if (!needle) return true;
				return (
					item.title.toLowerCase().includes(needle) ||
					item.slug.toLowerCase().includes(needle) ||
					item.description.toLowerCase().includes(needle)
				);
			})
			.sort((a, b) => Number(a.isBuiltin) - Number(b.isBuiltin) || a.title.localeCompare(b.title));
	}, [filter, plugins, searchQuery]);

	const filterItems: Array<{ key: PluginManageFilter; label: string }> = [
		{ key: "all", label: `${t("manage.plugins.filterAll")} ${counts.all}` },
		{ key: "user", label: `${t("manage.plugins.filterUser")} ${counts.user}` },
		{ key: "builtin", label: `${t("manage.plugins.filterBuiltin")} ${counts.builtin}` },
	];

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
					<SegmentedControl items={filterItems} value={filter} onChange={setFilter} />
					<div className="relative min-w-44 flex-1 max-w-64">
						<span className="icon-[solar--magnifer-linear] absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/40" />
						<Input
							type="text"
							placeholder={t("manage.plugins.searchPlaceholder")}
							value={searchQuery}
							onChange={(event) => setSearchQuery(event.target.value)}
							className={cn(INPUT_FILL_CLASS, "h-8 pl-8 pr-3 text-[12px]")}
						/>
					</div>
				</div>
				<Button variant="outline" size="sm" onClick={onImportPlugin}>
					<span className="icon-[solar--upload-linear] h-3.5 w-3.5" />
					{t("manage.plugins.importPackage")}
				</Button>
			</div>

			{filtered.length === 0 ? (
				<div className="flex min-h-48 flex-col items-center justify-center gap-3 rounded-xl border border-border/50 bg-card/30 p-6 text-center">
					<span className="icon-[solar--widget-linear] h-9 w-9 text-muted-foreground/50" />
					<div>
						<p className="text-[13px] font-semibold text-foreground">
							{searchQuery ? t("empty.noMatch") : t("manage.plugins.emptyTitle")}
						</p>
						<p className="mt-1 text-[11px] text-muted-foreground/60">
							{searchQuery ? t("empty.noMatchHint") : t("manage.plugins.emptyHint")}
						</p>
					</div>
					{!searchQuery && (
						<Button variant="secondary" size="sm" onClick={onOpenHome}>
							<span className="icon-[solar--compass-linear] h-3.5 w-3.5" />
							{t("manage.actions.exploreMarket")}
						</Button>
					)}
				</div>
			) : (
				<div className="flex flex-col gap-2">
					{filtered.map((item) => {
						const isRequired = Boolean(item.plugin?.required);
						const versionLabel = item.localVersion ?? item.version;
						return (
							<div
								key={item.id}
								className="flex items-center justify-between gap-3 rounded-xl border border-border/50 bg-card/40 px-3.5 py-3 transition-colors duration-200 hover:border-primary/30 hover:bg-card/60"
							>
								<div className="flex min-w-0 flex-1 items-start gap-3">
									<AbilityIcon type="plugin" icon={item.icon} className="h-8 w-8 rounded-lg" iconClassName="h-4 w-4" />
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-1.5">
											<button
												type="button"
												onClick={() => onOpenDetail(item)}
												className="truncate text-left text-[13px] font-semibold text-foreground transition-colors hover:text-primary"
											>
												{item.title}
											</button>
											{versionLabel && (
												<span className="font-mono text-[11px] text-muted-foreground/60">v{versionLabel}</span>
											)}
											{item.isBuiltin && (
												<span className="rounded-full bg-accent/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
													{t("status.builtin")}
												</span>
											)}
											{isRequired && (
												<span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
													{t("manage.plugins.required")}
												</span>
											)}
											{item.needsUpdate && (
												<span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-400">
													{t("status.updateAvailable")}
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
									{item.needsUpdate && (
										<Button
											variant="secondary"
											size="sm"
											disabled={item.busy}
											onClick={() => model.install(item)}
											className="h-7 px-2.5 text-[11px]"
										>
											{t("actions.update")}
										</Button>
									)}
									<Button
										variant="ghost"
										size="icon-xs"
										disabled={item.busy}
										aria-label={t("actions.reload")}
										title={t("actions.reload")}
										onClick={() => model.reloadPlugin(item)}
										className="text-muted-foreground"
									>
										<span className={cn("icon-[solar--refresh-linear] h-3.5 w-3.5", item.busy && "animate-spin")} />
									</Button>
									<Button
										variant="ghost"
										size="icon-xs"
										aria-label={t("actions.viewDetails")}
										title={t("actions.viewDetails")}
										onClick={() => onOpenDetail(item)}
										className="text-muted-foreground"
									>
										<span className="icon-[solar--info-circle-linear] h-3.5 w-3.5" />
									</Button>
									{!item.isBuiltin && !isRequired && (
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
									)}
									<Switch
										aria-label={t("manage.plugins.toggleAria", { name: item.title })}
										checked={item.enabled}
										disabled={item.busy || isRequired}
										onCheckedChange={() => model.toggle(item)}
									/>
								</div>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
