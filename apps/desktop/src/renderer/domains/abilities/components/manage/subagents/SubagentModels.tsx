import { type ModelOption, ModelSelect } from "@shared/components/ModelSelect";
import { resolveReasoning } from "@shared/components/ModelSelect/resolveReasoning";
import { Button } from "@shared/components/ui/button";
import { Switch } from "@shared/components/ui/switch";
import type { SubagentDefinition } from "@tengen/coding-agent/session-extensions";
import { useId } from "react";
import { useTranslation } from "react-i18next";

type Models = SubagentDefinition["models"];
type Choice = Models["choices"][number];

export function validModels(models: Models, options: readonly ModelOption[]) {
	const hasDefault =
		models.default === "parent"
			? models.allowParent
			: models.choices.some((choice) => choice.modelKey === models.default);
	return (
		hasDefault &&
		models.choices.every((choice) => {
			const option = options.find((item) => item.key === choice.modelKey);
			if (!option) return false;
			const preset = resolveReasoning(option);
			if (!preset) return !choice.levels.length && !choice.defaultLevel;
			return (
				Boolean(choice.defaultLevel && choice.levels.includes(choice.defaultLevel)) &&
				choice.levels.every((level) => preset.levels.includes(level))
			);
		})
	);
}

interface ModelsProps {
	models: Models;
	options: readonly ModelOption[];
	onChange: (models: Models) => void;
}

export function SubagentModels({ models, options, onChange }: ModelsProps) {
	const { t } = useTranslation("abilities", { keyPrefix: "manage.subagents" });
	const id = useId();
	function addModel(key: string | null) {
		if (!key || models.choices.some((choice) => choice.modelKey === key)) return;
		const option = options.find((item) => item.key === key);
		if (!option) return;
		const preset = resolveReasoning(option);
		const choice: Choice = {
			modelKey: key,
			levels: preset?.levels ?? [],
			...(preset && { defaultLevel: preset.default }),
		};
		onChange({ ...models, choices: [...models.choices, choice] });
	}
	function updateChoice(next: Choice) {
		onChange({
			...models,
			choices: models.choices.map((choice) => (choice.modelKey === next.modelKey ? next : choice)),
		});
	}
	function defaultRadio(key: string, name: string, disabled: boolean) {
		return (
			<label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-[12px] font-medium">
				<input
					type="radio"
					name={id}
					checked={models.default === key}
					disabled={disabled}
					aria-label={t("setDefault", { name })}
					className="accent-primary"
					onChange={() => onChange({ ...models, default: key })}
				/>
				<span className="break-all">{name}</span>
			</label>
		);
	}
	return (
		<fieldset className="min-w-0 space-y-2">
			<legend className="text-[13px] font-medium">{t("models")}</legend>
			<p className="text-[12px] text-muted-foreground">{t("modelsHint")}</p>
			<div className="flex items-center justify-between gap-2 rounded-xl border border-border/50 px-3 py-2.5">
				{defaultRadio("parent", t("parent"), !models.allowParent)}
				<Switch
					checked={models.allowParent}
					disabled={models.default === "parent"}
					aria-label={t("allowParent")}
					size="sm"
					onCheckedChange={(allowParent) => onChange({ ...models, allowParent })}
				/>
			</div>
			{models.choices.map((choice) => {
				const key = choice.modelKey;
				const option = options.find((item) => item.key === key);
				const preset = resolveReasoning(option);
				const stale =
					choice.levels.some((level) => !preset?.levels.includes(level)) ||
					(!preset && choice.defaultLevel !== undefined);
				return (
					<div key={key} className="space-y-2 rounded-xl border border-border/50 px-3 py-2.5">
						<div className="flex items-center gap-2">
							{defaultRadio(key, key, !option)}
							{(!option || stale) && <span className="text-[12px] text-destructive">{t("unavailable")}</span>}
							<Button
								variant="ghost"
								size="icon-sm"
								disabled={models.default === key}
								aria-label={t("removeModel", { name: key })}
								onClick={() =>
									onChange({ ...models, choices: models.choices.filter((item) => item.modelKey !== key) })
								}
							>
								<span aria-hidden className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" />
							</Button>
						</div>
						{preset && (
							<div className="flex flex-wrap items-center gap-1.5 text-[12px]">
								<span className="text-muted-foreground">{t("levels")}</span>
								{preset.levels.map((level) => {
									const checked = choice.levels.includes(level);
									return (
										<label
											key={level}
											className="flex cursor-pointer items-center gap-1.5 rounded-lg bg-muted px-2 py-1 has-checked:bg-primary/10 has-checked:text-primary"
										>
											<input
												type="checkbox"
												className="accent-primary"
												checked={checked}
												disabled={choice.defaultLevel === level}
												onChange={() =>
													updateChoice({
														...choice,
														levels: checked
															? choice.levels.filter((item) => item !== level)
															: [...choice.levels, level],
													})
												}
											/>
											{level}
										</label>
									);
								})}
								<label className="flex items-center gap-1.5 text-muted-foreground">
									{t("defaultLevel")}
									<select
										className="rounded-lg bg-muted px-2 py-1 text-foreground"
										value={choice.defaultLevel ?? ""}
										onChange={(event) => updateChoice({ ...choice, defaultLevel: event.target.value })}
									>
										{choice.levels.map((level) => (
											<option key={level} value={level}>
												{level}
											</option>
										))}
									</select>
								</label>
							</div>
						)}
					</div>
				);
			})}
			{options.length ? (
				<ModelSelect value={null} onChange={addModel} ariaLabel={t("addModel")} placeholder={t("addModel")} />
			) : (
				<p className="text-[12px] text-muted-foreground">{t("noModels")}</p>
			)}
		</fieldset>
	);
}
