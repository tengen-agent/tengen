import {
	Select,
	SelectContent,
	SelectItem,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui/select";
import { useTranslation } from "react-i18next";

export const GLOBAL_PROJECT_SCOPE_VALUE = "__global__";

export interface ProjectScopeOption {
	readonly cwd: string;
	readonly label: string;
	readonly isDefault?: boolean;
	readonly isRemote?: boolean;
}

export interface ProjectScopeSelectorProps {
	readonly value: string | undefined;
	readonly projects: readonly ProjectScopeOption[];
	readonly onChange: (cwd: string | undefined) => void;
	readonly ariaLabel?: string;
}

/**
 * 全局默认 / 具体项目上下文选择器。
 * 供「技能管理」与「MCP 管理」两个标签复用。
 */
export function ProjectScopeSelector({
	value,
	projects,
	onChange,
	ariaLabel,
}: ProjectScopeSelectorProps): JSX.Element {
	const { t } = useTranslation("abilities");
	const selectedValue = value ?? GLOBAL_PROJECT_SCOPE_VALUE;
	const selectedProject = value ? projects.find((project) => project.cwd === value) : undefined;

	return (
		<Select
			value={selectedValue}
			onValueChange={(next) => onChange(next === GLOBAL_PROJECT_SCOPE_VALUE ? undefined : next)}
		>
			<SelectTrigger
				aria-label={ariaLabel ?? t("manage.projectSelector.ariaLabel")}
				className="h-8 min-w-44 max-w-60 shrink-0 rounded-lg border-border/60 bg-card/50 px-2.5 text-[12px]"
			>
				<span className="flex min-w-0 items-center gap-1.5 truncate">
					<span
						aria-hidden="true"
						className={
							selectedProject
								? selectedProject.isRemote
									? "icon-[solar--server-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground/70"
									: "icon-[solar--folder-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground/70"
								: "icon-[solar--global-linear] h-3.5 w-3.5 shrink-0 text-primary"
						}
					/>
					<SelectValue placeholder={t("manage.projectSelector.global")}>
						<span className="truncate">
							{selectedProject ? selectedProject.label : t("manage.projectSelector.global")}
						</span>
					</SelectValue>
				</span>
			</SelectTrigger>
			<SelectContent align="end" className="max-w-72">
				<SelectItem value={GLOBAL_PROJECT_SCOPE_VALUE}>
					<span className="flex items-center gap-2">
						<span className="icon-[solar--global-linear] h-3.5 w-3.5 shrink-0 text-primary" />
						<span>{t("manage.projectSelector.global")}</span>
					</span>
				</SelectItem>
				{projects.length > 0 && <SelectSeparator />}
				{projects.map((project) => (
					<SelectItem key={project.cwd} value={project.cwd}>
						<span className="flex min-w-0 items-center gap-2">
							<span
								className={
									project.isRemote
										? "icon-[solar--server-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground/70"
										: "icon-[solar--folder-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground/70"
								}
							/>
							<span className="truncate">{project.label}</span>
						</span>
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
