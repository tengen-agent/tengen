import { useModelOptions } from "@shared/components/ModelSelect";
import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { Input } from "@shared/components/ui/input";
import { Switch } from "@shared/components/ui/switch";
import { Textarea } from "@shared/components/ui/textarea";
import type { SubagentDefinition, SubagentSettings } from "@tengen/coding-agent/session-extensions";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { useSubagentSettings } from "../../../hooks/useSubagentSettings";
import { resetSubagent, saveSubagent, type SubagentCatalog, type SubagentEntry } from "../../../lib/subagent-settings";
import { SubagentModels, validModels } from "./SubagentModels";
import { SubagentSelectionField } from "./SubagentSelectionField";

interface EditorProps {
	entry: SubagentEntry;
	catalog: SubagentCatalog;
	initialRevision: number;
	settings: ReturnType<typeof useSubagentSettings>;
	onClose: () => void;
}

type Confirmation = "discard" | "reset" | "delete" | "reload";

export function SubagentEditor({ entry, catalog, initialRevision, settings, onClose }: EditorProps) {
	const { t } = useTranslation("abilities", { keyPrefix: "manage.subagents" });
	const { options } = useModelOptions();
	const [draft, setDraft] = useState(entry.definition);
	const [confirm, setConfirm] = useState<Confirmation>();
	const id = useId();
	const nameField = useRef<HTMLInputElement>(null);
	const cancelButton = useRef<HTMLButtonElement>(null);
	const [trigger] = useState(() => document.activeElement);
	const isPlugin = entry.source === "plugin";
	const isNew = entry.source === "custom" && !catalog.settings.custom.some((item) => item.id === draft.id);
	const dirty = JSON.stringify(draft) !== JSON.stringify(entry.definition);
	const conflict =
		initialRevision !== catalog.settings.revision ||
		settings.error === "conflict" ||
		(isPlugin && JSON.stringify(catalog.plugins.find((item) => item.id === draft.id)) !== JSON.stringify(entry.base));
	const busy = settings.saving || settings.loading;
	const invalidModels = !isPlugin && !validModels(draft.models, options);
	const incomplete = !draft.label.trim() || !draft.description.trim() || !draft.instructions.trim();
	const error = conflict ? "conflict" : (settings.error ?? (invalidModels ? "invalidModels" : undefined));
	const pluginLimit = entry.base.tools.mode === "allow" ? entry.base.tools.names : [];
	const override = catalog.settings.overrides[draft.id] ?? catalog.settings.pluginOverrides[draft.id] ?? {};
	const fieldNames = {
		label: t("name"),
		description: t("description"),
		instructions: t("instructions"),
		enabled: t("status"),
		tools: t("tools"),
		skills: t("skills"),
		mcp: t("mcp"),
		context: t("full"),
		todo: t("todo"),
		models: t("models"),
	};
	const resetFields = Object.entries(fieldNames)
		.filter(([key]) => Object.hasOwn(override, key))
		.map(([, label]) => label)
		.join(", ");
	const change = (patch: Partial<SubagentDefinition>) => setDraft((previous) => ({ ...previous, ...patch }));
	function dismiss() {
		if (settings.saving) return;
		if (dirty) setConfirm("discard");
		else onClose();
	}
	async function persist(next: SubagentSettings) {
		if (!conflict && (await settings.save(next))) onClose();
	}
	function confirmAction(action: Confirmation) {
		setConfirm(undefined);
		switch (action) {
			case "delete":
				void persist({
					...catalog.settings,
					custom: catalog.settings.custom.filter((item) => item.id !== draft.id),
				});
				break;
			case "reset":
				void persist(resetSubagent(catalog.settings, entry));
				break;
			case "reload":
				onClose();
				void settings.reload();
				break;
			case "discard":
				onClose();
		}
	}
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) dismiss();
			}}
		>
			<DialogContent
				showCloseButton={false}
				className="top-0 right-0 bottom-0 left-auto flex h-full w-full max-w-xl flex-col gap-0 rounded-none rounded-l-xl p-0 [transform:none]"
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					nameField.current?.focus();
				}}
				onCloseAutoFocus={(event) => {
					if (trigger instanceof HTMLElement && trigger.isConnected) {
						event.preventDefault();
						trigger.focus();
					}
				}}
			>
				<DialogHeader className="shrink-0 border-b border-border/50 px-6 py-4">
					<DialogTitle className="text-[15px]">
						{isNew ? t("create") : t("edit", { name: entry.definition.label })}
					</DialogTitle>
					<DialogDescription className="text-[12px]">
						{isPlugin ? t("pluginHint") : t("editorHint")}
					</DialogDescription>
				</DialogHeader>
				<fieldset
					disabled={busy}
					className="min-h-0 min-w-0 flex-1 space-y-5 overflow-y-auto px-6 py-5 text-[13px]"
				>
					<label htmlFor={`${id}-name`} className="block space-y-1.5">
						<span className="font-medium">{t("name")}</span>
						<Input
							id={`${id}-name`}
							ref={nameField}
							required
							maxLength={80}
							readOnly={isPlugin}
							value={draft.label}
							onChange={(event) => change({ label: event.target.value })}
						/>
					</label>
					<label htmlFor={`${id}-description`} className="block space-y-1.5">
						<span className="font-medium">{t("description")}</span>
						<Textarea
							id={`${id}-description`}
							required
							maxLength={2000}
							readOnly={isPlugin}
							className="max-h-40 text-[13px]"
							value={draft.description}
							onChange={(event) => change({ description: event.target.value })}
						/>
					</label>
					<SubagentSelectionField
						label={t("tools")}
						selection={draft.tools}
						limit={isPlugin ? pluginLimit : undefined}
						names={catalog.tools}
						onChange={(tools) => change({ tools })}
					/>
					<label htmlFor={`${id}-instructions`} className="block space-y-1.5">
						<span className="font-medium">{t("instructions")}</span>
						<Textarea
							id={`${id}-instructions`}
							required
							maxLength={32000}
							readOnly={isPlugin}
							className="min-h-36 max-h-72 font-mono text-[12px]"
							value={draft.instructions}
							onChange={(event) => change({ instructions: event.target.value })}
						/>
					</label>
					{!isPlugin && (
						<details className="space-y-4 border-t border-border/50 pt-4" open={invalidModels || undefined}>
							<summary className="cursor-pointer font-medium">{t("advanced")}</summary>
							<SubagentModels
								models={draft.models}
								options={options}
								onChange={(models) => change({ models })}
							/>
							<div className="flex items-center justify-between gap-3">
								<div>
									<p className="font-medium">{t("full")}</p>
									<p className="text-[12px] text-muted-foreground">{t("contextHint")}</p>
								</div>
								<Switch
									aria-label={t("full")}
									checked={draft.context === "full"}
									onCheckedChange={(checked) => change({ context: checked ? "full" : "fresh" })}
								/>
							</div>
							<SubagentSelectionField
								label={t("skills")}
								selection={draft.skills}
								names={catalog.skills}
								onChange={(skills) => change({ skills })}
							/>
							<SubagentSelectionField
								label={t("mcp")}
								selection={draft.mcp}
								names={catalog.mcp}
								onChange={(mcp) => change({ mcp })}
							/>
							<label htmlFor={`${id}-todo`} className="flex items-center justify-between gap-2 font-medium">
								{t("todo")}
								<Switch id={`${id}-todo`} checked={draft.todo} onCheckedChange={(todo) => change({ todo })} />
							</label>
						</details>
					)}
				</fieldset>
				{error && (
					<div
						role="alert"
						className="flex items-center justify-between gap-2 px-6 pb-3 text-[12px] text-destructive"
					>
						{t(error)}
						{(conflict || settings.error === "loadError") && (
							<Button variant="outline" size="sm" onClick={() => setConfirm("reload")}>
								{t("reload")}
							</Button>
						)}
					</div>
				)}
				<div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border/50 bg-muted/40 px-6 py-4">
					{!isNew &&
						(entry.source === "custom" ||
							catalog.settings.overrides[draft.id] ||
							catalog.settings.pluginOverrides[draft.id]) && (
							<Button
								variant={entry.source === "custom" ? "destructive" : "ghost"}
								disabled={busy || conflict}
								className="mr-auto"
								onClick={() => setConfirm(entry.source === "custom" ? "delete" : "reset")}
							>
								{entry.source === "custom" ? t("delete") : t("reset")}
							</Button>
						)}
					<Button variant="ghost" disabled={settings.saving} onClick={dismiss}>
						{t("cancel")}
					</Button>
					<Button
						variant="primary"
						disabled={busy || incomplete || conflict || invalidModels || (!dirty && !isNew)}
						onClick={() =>
							void persist(
								saveSubagent(catalog.settings, {
									...entry,
									definition: { ...draft, label: draft.label.trim() },
								}),
							)
						}
					>
						{settings.saving ? t("saving") : t("save")}
					</Button>
				</div>
				{confirm && (
					<Dialog
						open
						onOpenChange={(open) => {
							if (!open) setConfirm(undefined);
						}}
					>
						<DialogContent
							showCloseButton={false}
							onOpenAutoFocus={(event) => {
								event.preventDefault();
								cancelButton.current?.focus();
							}}
						>
							<DialogHeader>
								<DialogTitle>{t(confirm)}</DialogTitle>
								<DialogDescription>
									{t(`confirm.${confirm}`, { name: entry.definition.label, fields: resetFields })}
								</DialogDescription>
							</DialogHeader>
							<DialogFooter>
								<Button ref={cancelButton} variant="ghost" onClick={() => setConfirm(undefined)}>
									{t("cancel")}
								</Button>
								<Button variant="destructive" onClick={() => confirmAction(confirm)}>
									{t(confirm)}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				)}
			</DialogContent>
		</Dialog>
	);
}
