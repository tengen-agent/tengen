import type { JSX, ReactNode } from "react";
import { ButtonGroup, ButtonGroupItem, cn } from "@tengen-agent/ui";
import { SettingSection, settingRowDividerClass, type SettingSectionMeta } from "./SettingChrome";

export interface ArchivedProjectRowView {
	readonly path: string;
	readonly name: string;
}

export interface ArchivedProjectsSettingsViewLabels {
	readonly title: string;
	readonly empty: string;
	readonly sectionTitle: string;
	readonly unarchive: string;
	readonly deleteProject: string;
	readonly selectProject: (name: string) => string;
	/** 已带数量的失败提示，仅在 failedCount > 0 时显示。 */
	readonly batchFailed: string;
}

export interface ArchivedProjectsSettingsViewProps {
	readonly labels: ArchivedProjectsSettingsViewLabels;
	readonly projects: readonly ArchivedProjectRowView[];
	readonly section: SettingSectionMeta;
	readonly selected: ReadonlySet<string>;
	/** 多选模式：由页头的选择/完成按钮控制，行首才出现选框。 */
	readonly selecting: boolean;
	/** 标题行右侧的操作按钮组（如选择 / 全选 / 完成）。 */
	readonly headerAction?: ReactNode;
	/** 底部悬浮批量操作条（多选态时贴在滚动容器底部）。 */
	readonly footerOverlay?: ReactNode;
	readonly busy?: boolean;
	readonly failedCount?: number;
	readonly onUnarchive: (path: string) => void;
	readonly onDelete: (path: string) => void;
	readonly onToggleSelected: (path: string) => void;
}

function SelectBox({
	checked,
	label,
	disabled,
	onToggle,
}: {
	checked: boolean;
	label: string;
	disabled?: boolean;
	onToggle: () => void;
}): JSX.Element {
	return (
		<button
			type="button"
			role="checkbox"
			aria-checked={checked}
			aria-label={label}
			disabled={disabled}
			onClick={(event) => {
				event.stopPropagation();
				onToggle();
			}}
			className={cn(
				"flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors disabled:opacity-50",
				checked ? "border-primary bg-primary" : "border-border bg-card hover:bg-accent",
			)}
		>
			{checked && <span aria-hidden="true" className="icon-[mdi--check] h-3 w-3 text-primary-foreground" />}
		</button>
	);
}

/**
 * 设置 → 已归档。
 *
 * 平时就是一张普通列表；点页头的「选择」进入多选，行首出现选框，批量操作走底部的
 * 悬浮按钮条（全选 / 取消归档 / 删除 / 完成），删除仍需一次确认。
 */
export function ArchivedProjectsSettingsView({
	labels,
	projects,
	section,
	selected,
	selecting,
	headerAction,
	footerOverlay,
	busy = false,
	failedCount = 0,
	onUnarchive,
	onDelete,
	onToggleSelected,
}: ArchivedProjectsSettingsViewProps): JSX.Element {
	return (
		<div className={cn("relative mx-auto w-full max-w-[680px] px-8 pt-2 pb-4", selecting && "pb-20")}>
			<div className="mb-6 flex items-center justify-between gap-3">
				<h1 className="text-[20px] font-bold text-foreground">{labels.title}</h1>
				{headerAction}
			</div>

			{projects.length === 0 ? (
				<div className="flex flex-col items-center gap-2.5 py-16 text-center">
					<span className="icon-[mdi--archive-off-outline] h-8 w-8 text-muted-foreground" />
					<p className="text-[13px] text-muted-foreground">{labels.empty}</p>
				</div>
			) : (
				<SettingSection title={labels.sectionTitle} section={section}>
					{failedCount > 0 && (
						<div role="alert" className="mx-4 border-b border-border/60 py-2 text-[12px] text-destructive dark:border-border">
							{labels.batchFailed}
						</div>
					)}
					{projects.map((entry) => (
						<div
							key={entry.path}
							onClick={selecting && !busy ? () => onToggleSelected(entry.path) : undefined}
							className={cn(
								"flex items-center gap-3 px-4 py-3.5",
								settingRowDividerClass,
								selecting && "cursor-pointer transition-colors hover:bg-accent/40",
							)}
						>
							{selecting && (
								<SelectBox
									checked={selected.has(entry.path)}
									label={labels.selectProject(entry.name)}
									disabled={busy}
									onToggle={() => onToggleSelected(entry.path)}
								/>
							)}
							<span className="icon-[mdi--folder-outline] h-4 w-4 shrink-0 text-muted-foreground" />
							<div className="min-w-0 flex-1">
								<div className="text-[13px] font-medium text-foreground">{entry.name}</div>
								<div className="mt-0.5 truncate text-[11px] text-muted-foreground">{entry.path}</div>
							</div>
							<ButtonGroup
								blur={false}
								onClick={(event) => event.stopPropagation()}
							>
								<ButtonGroupItem
									title={labels.unarchive}
									aria-label={labels.unarchive}
									disabled={busy}
									icon={<span className="icon-[solar--archive-up-linear] size-3.5" aria-hidden="true" />}
									onClick={() => onUnarchive(entry.path)}
								/>
								<ButtonGroupItem
									title={labels.deleteProject}
									aria-label={labels.deleteProject}
									disabled={busy}
									icon={<span className="icon-[solar--trash-bin-trash-linear] size-3.5" aria-hidden="true" />}
									className="hover:text-destructive"
									onClick={() => onDelete(entry.path)}
								/>
							</ButtonGroup>
						</div>
					))}
				</SettingSection>
			)}

			{footerOverlay && (
				<div className="pointer-events-none sticky bottom-4 z-10 mt-4 flex justify-center">
					<div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-full bg-background/85 p-1 shadow-md backdrop-blur-md">
						{footerOverlay}
					</div>
				</div>
			)}
		</div>
	);
}
