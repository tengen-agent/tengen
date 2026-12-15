import { Button } from "@shared/components/ui/button";
import { Input } from "@shared/components/ui/input";
import { Switch } from "@shared/components/ui/switch";
import { cn, INPUT_FILL_CLASS } from "@tengen-agent/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSubagentSettings } from "../../../hooks/useSubagentSettings";
import { createSubagent, getSubagentEntries, saveSubagent, type SubagentEntry } from "../../../lib/subagent-settings";
import { SubagentEditor } from "./SubagentEditor";

const typeIcons: Record<string, string> = {
	explorer: "icon-[solar--magnifer-linear]",
	reviewer: "icon-[solar--document-text-linear]",
	implementer: "icon-[solar--code-square-linear]",
	tester: "icon-[solar--checklist-minimalistic-linear]",
	"ui-designer": "icon-[solar--palette-linear]",
};

interface RowProps {
	entry: SubagentEntry;
	busy: boolean;
	onEdit: () => void;
	onCopy: () => void;
	onToggle: (enabled: boolean) => void;
}

function SubagentRow({ entry, busy, onEdit, onCopy, onToggle }: RowProps) {
	const { t } = useTranslation("abilities", { keyPrefix: "manage.subagents" });
	const { label, description, tools, models, context, id, enabled } = entry.definition;
	const choice = models.choices.find((item) => item.modelKey === models.default);
	const modelLabel =
		models.default === "parent" ? t("parent") : [models.default, choice?.defaultLevel].filter(Boolean).join(" · ");
	const toolSummary =
		tools.mode === "allow"
			? tools.names.join(", ") || t("noTools")
			: tools.mode === "none"
				? t("noTools")
				: t("inheritTools");
	return (
		<div className="flex items-center gap-3 rounded-xl border border-border/50 bg-card/40 px-3.5 py-3 transition-colors duration-200 hover:border-primary/40 hover:bg-card/60">
			<div className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground sm:flex">
				<span aria-hidden className={cn("h-4 w-4", typeIcons[id] ?? "icon-[solar--user-circle-linear]")} />
			</div>
			<div className="min-w-0 flex-1">
				<div className="flex min-w-0 items-center gap-2">
					<h3 className="truncate text-[13px] font-semibold" title={label}>
						{label}
					</h3>
					{entry.source === "plugin" && (
						<span className="truncate text-[11px] text-muted-foreground">{id.split(":")[1]}</span>
					)}
				</div>
				<p className="my-1 line-clamp-2 break-words text-[12px] text-muted-foreground" title={description}>
					{description}
				</p>
				<div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
					<span className="max-w-full truncate rounded-lg bg-muted px-2 py-0.5" title={modelLabel}>
						{modelLabel}
					</span>
					<span className="rounded-lg bg-muted px-2 py-0.5">{t(context)}</span>
					<span className="max-w-full truncate px-1 font-mono" title={toolSummary}>
						{toolSummary}
					</span>
				</div>
			</div>
			<div className="flex shrink-0 flex-wrap items-center gap-1">
				<Button
					variant="ghost"
					size="icon-sm"
					disabled={busy}
					onClick={onEdit}
					title={t("edit", { name: label })}
					aria-label={t("edit", { name: label })}
				>
					<span aria-hidden className="icon-[solar--pen-2-linear] h-3.5 w-3.5" />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					disabled={busy}
					onClick={onCopy}
					title={t("copy", { name: label })}
					aria-label={t("copy", { name: label })}
				>
					<span aria-hidden className="icon-[solar--copy-linear] h-3.5 w-3.5" />
				</Button>
				<Switch
					className="ml-1"
					checked={enabled}
					disabled={busy}
					aria-label={t("enable", { name: label })}
					onCheckedChange={onToggle}
				/>
			</div>
		</div>
	);
}

export function SubagentManagement() {
	const { t } = useTranslation("abilities", { keyPrefix: "manage.subagents" });
	const settings = useSubagentSettings();
	const concurrencyId = useId();
	const queueId = useId();
	const { catalog, loading, saving, error, save } = settings;
	const [query, setQuery] = useState("");
	const [editor, setEditor] = useState<{ entry: SubagentEntry; revision: number }>();
	const busy = loading || saving;
	const needle = query.trim().toLowerCase();
	const entries = catalog
		? getSubagentEntries(catalog).filter(
				({ definition: item }) =>
					!needle || [item.id, item.label, item.description].some((text) => text.toLowerCase().includes(needle)),
			)
		: [];
	function edit(entry: SubagentEntry) {
		if (!catalog) return;
		settings.clearError();
		setEditor({ entry, revision: catalog.settings.revision });
	}
	return (
		<div className="space-y-5">
			<div className="flex flex-wrap items-center gap-2.5">
				<div className="relative min-w-44 max-w-80 flex-1">
					<span
						aria-hidden
						className="icon-[solar--magnifer-linear] absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
					/>
					<Input
						type="search"
						aria-label={t("search")}
						placeholder={t("search")}
						className={cn(INPUT_FILL_CLASS, "h-8 pl-8 text-[12px]")}
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</div>
				{catalog && (
					<label
						htmlFor={concurrencyId}
						className="ml-auto flex items-center gap-2 text-[12px] text-muted-foreground"
					>
						{t("concurrency")}
						<Input
							id={concurrencyId}
							className="h-8 w-16 text-[13px] text-foreground tabular-nums"
							type="number"
							min={1}
							max={8}
							disabled={busy}
							value={catalog.settings.maxConcurrent}
							onChange={(event) => {
								const value = event.target.valueAsNumber;
								if (Number.isInteger(value) && value >= 1 && value <= 8)
									void save({ ...catalog.settings, maxConcurrent: value });
							}}
						/>
					</label>
				)}
				{catalog && (
					<label htmlFor={queueId} className="flex items-center gap-2 text-[12px] text-muted-foreground">
						{t("queueLimit")}
						<Input
							key={catalog.settings.revision}
							id={queueId}
							aria-describedby={`${queueId}-hint`}
							className="h-8 w-16 text-[13px] text-foreground tabular-nums"
							type="number"
							min={0}
							max={64}
							step={1}
							required
							disabled={busy}
							defaultValue={catalog.settings.maxQueued}
							onBlur={(event) => {
								const input = event.currentTarget;
								const value = input.valueAsNumber;
								// 多位数输入结束后再保存，避免首位触发异步重载。
								input.value = String(catalog.settings.maxQueued);
								if (Number.isInteger(value) && value >= 0 && value <= 64 && value !== catalog.settings.maxQueued) {
									void save({ ...catalog.settings, maxQueued: value });
								}
							}}
						/>
					</label>
				)}
				<Button
					size="icon-sm"
					variant="ghost"
					aria-label={t("reload")}
					disabled={busy}
					onClick={() => void settings.reload()}
				>
					<span aria-hidden className="icon-[solar--refresh-linear] h-3.5 w-3.5" />
				</Button>
				<Button variant="primary" disabled={!catalog || busy} onClick={() => edit(createSubagent())}>
					<span aria-hidden className="icon-[solar--add-circle-linear] h-3.5 w-3.5" />
					{t("create")}
				</Button>
			</div>
			{catalog && (
				<p id={`${queueId}-hint`} className="text-[12px] text-muted-foreground">
					{t("queueHint")}
				</p>
			)}
			{!editor && error && (
				<div role="alert" className="flex items-center gap-2 text-[12px] text-destructive">
					{t(error)}
					<Button variant="outline" size="sm" disabled={busy} onClick={() => void settings.reload()}>
						{t("retry")}
					</Button>
				</div>
			)}
			{loading && <output className="text-[12px] text-muted-foreground">{t("loading")}</output>}
			{catalog && !entries.length && (
				<p className="py-6 text-center text-[13px] text-muted-foreground">{t("empty")}</p>
			)}
			{catalog &&
				(["builtin", "custom", "plugin"] as const).map((source) => {
					const items = entries.filter((item) => item.source === source);
					if (!items.length) return null;
					return (
						<section key={source} className="space-y-2" aria-label={t(source)}>
							<h2 className="flex items-center justify-between gap-2 text-[13px] font-semibold">
								{t(source)}
								<span className="text-[11px] font-normal text-muted-foreground tabular-nums">
									{t("enabled", {
										enabled: items.filter(({ definition }) => definition.enabled).length,
										total: items.length,
									})}
								</span>
							</h2>
							{items.map((entry) => (
								<SubagentRow
									key={entry.definition.id}
									entry={entry}
									busy={busy}
									onEdit={() => edit(entry)}
									onCopy={() =>
										edit(createSubagent(t("copyName", { name: entry.definition.label }), entry.definition))
									}
									onToggle={(enabled) =>
										void save(
											saveSubagent(catalog.settings, {
												...entry,
												definition: { ...entry.definition, enabled },
											}),
										)
									}
								/>
							))}
						</section>
					);
				})}
			{editor && catalog && (
				<SubagentEditor
					entry={editor.entry}
					catalog={catalog}
					settings={settings}
					initialRevision={editor.revision}
					onClose={() => {
						settings.clearError();
						setEditor(undefined);
					}}
				/>
			)}
		</div>
	);
}
