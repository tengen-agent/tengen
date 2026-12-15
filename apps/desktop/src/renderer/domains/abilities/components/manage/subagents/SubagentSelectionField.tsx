import type { SubagentSelection } from "@tengen/coding-agent/session-extensions";
import { useId } from "react";
import { useTranslation } from "react-i18next";

interface SelectionProps {
	label: string;
	selection: SubagentSelection;
	names: readonly string[];
	// 插件仅能从声明过的工具中收窄权限，不能切换成继承父级所有工具。
	limit?: readonly string[];
	onChange: (selection: SubagentSelection) => void;
}

export function SubagentSelectionField({ label, selection, names, limit, onChange }: SelectionProps) {
	const { t } = useTranslation("abilities", { keyPrefix: "manage.subagents" });
	const group = useId();
	const selected = selection.mode === "allow" ? selection.names : [];
	const modes = limit ? (["none", "allow"] as const) : (["inherit", "none", "allow"] as const);
	const available = new Set(names);
	const choices = [...new Set([...(limit ?? names), ...selected])];
	return (
		<fieldset className="min-w-0 space-y-2">
			<legend className="text-[13px] font-medium">{label}</legend>
			<div className="flex flex-wrap gap-3 text-[12px]">
				{modes.map((mode) => (
					<label key={mode} className="flex cursor-pointer items-center gap-1.5">
						<input
							type="radio"
							name={group}
							className="accent-primary"
							checked={mode === selection.mode}
							onChange={() => onChange(mode === "allow" ? { mode, names: [] } : { mode })}
						/>
						{t(mode)}
					</label>
				))}
			</div>
			{selection.mode === "allow" && (
				<div className="flex max-h-44 flex-wrap gap-1.5 overflow-y-auto py-1">
					{choices.length === 0 && <span className="text-[12px] text-muted-foreground">{t("noChoices")}</span>}
					{choices.map((name) => {
						const checked = selected.includes(name);
						const missing = !available.has(name) || (limit && !limit.includes(name));
						return (
							<label
								key={name}
								className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-lg bg-muted px-2 py-1 text-[12px] has-checked:bg-primary/10 has-checked:text-primary"
							>
								<input
									type="checkbox"
									className="accent-primary"
									checked={checked}
									disabled={missing && !checked}
									onChange={() =>
										onChange({
											mode: "allow",
											names: checked ? selected.filter((item) => item !== name) : [...selected, name],
										})
									}
								/>
								<span className="break-all">{name}</span>
								{missing && <span className="text-destructive">{t("unavailable")}</span>}
							</label>
						);
					})}
				</div>
			)}
		</fieldset>
	);
}
