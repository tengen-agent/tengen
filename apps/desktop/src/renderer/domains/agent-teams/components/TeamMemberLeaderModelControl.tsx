import { resolveReasoning } from "@shared/components/ModelSelect/resolveReasoning";
import type { ModelOption } from "@shared/components/ModelSelect/useModelOptions";
import { cn, Input } from "@tengen-agent/ui";
import { type JSX, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

export interface TeamMemberLeaderModelControlProps {
	readonly allowedModelKeys: readonly string[];
	readonly options: readonly ModelOption[];
	readonly grouped?: ReadonlyMap<string, readonly ModelOption[]>;
	readonly labelFor?: (provider: string) => string;
	readonly disabled?: boolean;
	readonly defaultExpanded?: boolean;
	readonly onToggleModel: (modelKey: string) => void;
}

/**
 * 成员「可由主控控制」开启后的内联模型池勾选面板。
 * 刻意内联在 DetailDrawer 卡片内而非再开 Dialog，避免 Radix modal 焦点陷阱。
 */
export function TeamMemberLeaderModelControl({
	allowedModelKeys,
	options,
	grouped,
	labelFor,
	disabled = false,
	defaultExpanded = false,
	onToggleModel,
}: TeamMemberLeaderModelControlProps): JSX.Element {
	const { t } = useTranslation("agent-teams");
	const [expanded, setExpanded] = useState(defaultExpanded || allowedModelKeys.length === 0);
	const [query, setQuery] = useState("");

	const selectedSet = useMemo(() => new Set(allowedModelKeys), [allowedModelKeys]);
	const optionByKey = useMemo(() => new Map(options.map((option) => [option.key, option])), [options]);
	const unavailableKeys = useMemo(
		() => (options.length > 0 ? allowedModelKeys.filter((key) => !optionByKey.has(key)) : []),
		[allowedModelKeys, optionByKey, options.length],
	);

	const providerGroups = useMemo(() => {
		const map = new Map<string, ModelOption[]>();
		if (grouped && grouped.size > 0) {
			for (const [provider, list] of grouped.entries()) {
				map.set(provider, [...list]);
			}
		} else {
			for (const option of options) {
				const provider = option.provider || option.key.split("/")[0] || "default";
				const list = map.get(provider) ?? [];
				list.push(option);
				map.set(provider, list);
			}
		}
		const normalized = query.trim().toLocaleLowerCase();
		const result: Array<{ readonly provider: string; readonly label: string; readonly models: readonly ModelOption[] }> =
			[];
		for (const [provider, list] of map.entries()) {
			const providerLabel = labelFor ? labelFor(provider) : provider;
			const filtered = normalized
				? list.filter((option) =>
						[option.displayName, option.modelId, option.key, provider, providerLabel, ...(option.tags ?? [])]
							.filter(Boolean)
							.some((field) => String(field).toLocaleLowerCase().includes(normalized)),
					)
				: list;
			if (filtered.length > 0) {
				result.push({ provider, label: providerLabel, models: filtered });
			}
		}
		return result;
	}, [grouped, labelFor, options, query]);

	const displayNameFor = (key: string): string => optionByKey.get(key)?.displayName ?? key;

	return (
		<div className="flex flex-col gap-2 rounded-lg border border-border/50 bg-background/40 p-2.5">
			<div className="flex items-center justify-between gap-2">
				<span className="text-[12px] font-medium text-foreground">
					{t("settings.leaderControlCount", { count: allowedModelKeys.length })}
				</span>
				<button
					type="button"
					disabled={disabled}
					aria-expanded={expanded}
					onClick={() => setExpanded((current) => !current)}
					className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
				>
					<span>{expanded ? t("settings.leaderControlCollapse") : t("settings.leaderControlExpand")}</span>
					<span
						aria-hidden="true"
						className={cn(
							"h-3 w-3 transition-transform",
							expanded ? "icon-[solar--alt-arrow-up-linear]" : "icon-[solar--alt-arrow-down-linear]",
						)}
					/>
				</button>
			</div>

			{allowedModelKeys.length > 0 ? (
				<div className="flex flex-wrap gap-1">
					{allowedModelKeys.map((key) => {
						const isUnavailable = options.length > 0 && !optionByKey.has(key);
						const label = displayNameFor(key);
						return (
							<span
								key={key}
								className={cn(
									"inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]",
									isUnavailable
										? "border-destructive/40 bg-destructive/10 text-destructive"
										: "border-border/50 bg-card/60 text-foreground",
								)}
							>
								<span className="truncate">{label}</span>
								<button
									type="button"
									disabled={disabled}
									aria-label={t("settings.leaderControlRemoveModel", { model: label })}
									onClick={() => onToggleModel(key)}
									className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
								>
									<span aria-hidden="true" className="icon-[solar--close-circle-linear] h-3 w-3" />
								</button>
							</span>
						);
					})}
				</div>
			) : (
				<p className="text-[12px] text-amber-400">{t("settings.leaderControlEmpty")}</p>
			)}

			{unavailableKeys.length > 0 && (
				<p role="status" className="text-[12px] text-destructive">
					{t("settings.leaderControlUnavailable", { models: unavailableKeys.join(", ") })}
				</p>
			)}

			{expanded && (
				<div className="flex flex-col gap-2 border-t border-border/40 pt-2">
					<Input
						type="search"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						placeholder={t("settings.leaderControlSearchPlaceholder")}
						aria-label={t("settings.leaderControlSearchPlaceholder")}
						disabled={disabled}
						className="h-8 text-[12px]"
					/>
					<div className="max-h-52 space-y-2 overflow-y-auto pr-0.5">
						{providerGroups.length > 0 ? (
							providerGroups.map((group) => (
								<div key={group.provider} className="flex flex-col gap-0.5">
									<span className="px-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">
										{group.label}
									</span>
									{group.models.map((option) => {
										const checked = selectedSet.has(option.key);
										const reasoning = resolveReasoning(option);
										return (
											<button
												key={option.key}
												type="button"
												role="checkbox"
												aria-checked={checked}
												disabled={disabled}
												onClick={() => onToggleModel(option.key)}
												className={cn(
													"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-50",
													checked ? "bg-primary/10 text-foreground" : "text-foreground/90 hover:bg-muted/60",
												)}
											>
												<span
													aria-hidden="true"
													className={cn(
														"flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors",
														checked
															? "border-primary bg-primary text-primary-foreground"
															: "border-border bg-background/60 text-transparent",
													)}
												>
													<span className="icon-[solar--check-read-linear] h-2.5 w-2.5" />
												</span>
												<span className="min-w-0 flex-1">
													<span className="block truncate text-[12px] font-medium">
														{option.displayName || option.key}
													</span>
													{option.modelId && option.modelId !== option.displayName && (
														<span className="block truncate font-mono text-[10px] text-muted-foreground">
															{option.modelId}
														</span>
													)}
												</span>
												{reasoning && (
													<span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
														{t("settings.leaderControlSupportsReasoning")}
													</span>
												)}
											</button>
										);
									})}
								</div>
							))
						) : (
							<p className="py-4 text-center text-[12px] text-muted-foreground">
								{t("settings.leaderControlNoResults")}
							</p>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
