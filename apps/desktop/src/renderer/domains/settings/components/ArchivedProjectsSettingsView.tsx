import { ArchivedProjectsSettingsView as ThemeArchivedProjectsSettingsView } from "@tengen-agent/theme-ui/settings";
import { chromeButtonGroupVariant } from "@tengen-agent/theme-ui/shared";
import { ButtonGroup, ButtonGroupItem } from "@tengen-agent/ui/button-group";
import { useCallback, useState } from "react";
import { SETTINGS_SECTION } from "../registry";
import type { ArchivedProjectsSettingsModel } from "./useArchivedProjectsSettingsModel";

export interface ArchivedProjectsSettingsViewProps {
	model: ArchivedProjectsSettingsModel;
}

export function ArchivedProjectsSettingsView({ model }: ArchivedProjectsSettingsViewProps): JSX.Element {
	const [selecting, setSelecting] = useState(false);
	const selectedCount = model.selected.size;
	const allSelected = model.projects.length > 0 && selectedCount === model.projects.length;

	const exitSelection = useCallback(() => {
		setSelecting(false);
		model.actions.clearSelection();
	}, [model.actions]);

	const headerAction =
		model.projects.length > 0 ? (
			<ButtonGroup blur={false} variant={chromeButtonGroupVariant}>
				{selecting && (
					<ButtonGroupItem
						label={allSelected ? model.labels.deselectAll : model.labels.selectAll}
						icon={<span className="icon-[solar--checklist-minimalistic-linear] size-3.5" aria-hidden="true" />}
						disabled={model.busy}
						onClick={model.actions.toggleAll}
					/>
				)}
				<ButtonGroupItem
					label={selecting ? model.labels.selectDone : model.labels.selectMode}
					icon={
						<span
							aria-hidden="true"
							className={
								selecting
									? "icon-[mdi--check] size-3.5"
									: "icon-[solar--checklist-minimalistic-linear] size-3.5"
							}
						/>
					}
					active={selecting}
					onClick={() => (selecting ? exitSelection() : setSelecting(true))}
				/>
			</ButtonGroup>
		) : null;

	const footerOverlay =
		selecting && model.projects.length > 0 ? (
			<>
				<ButtonGroup blur={false} variant={chromeButtonGroupVariant}>
					<ButtonGroupItem
						label={allSelected ? model.labels.deselectAll : model.labels.selectAll}
						icon={<span className="icon-[solar--checklist-minimalistic-linear] size-3.5" aria-hidden="true" />}
						disabled={model.busy}
						onClick={model.actions.toggleAll}
					/>
				</ButtonGroup>
				<ButtonGroup blur={false} variant={chromeButtonGroupVariant}>
					<ButtonGroupItem
						label={model.labels.unarchive}
						icon={<span className="icon-[solar--archive-up-linear] size-3.5" aria-hidden="true" />}
						disabled={model.busy || selectedCount === 0}
						onClick={() => void model.actions.unarchiveSelected()}
					/>
					<ButtonGroupItem
						label={model.labels.deleteProject}
						icon={<span className="icon-[solar--trash-bin-trash-linear] size-3.5" aria-hidden="true" />}
						className="hover:text-destructive"
						disabled={model.busy || selectedCount === 0}
						onClick={model.actions.deleteSelected}
					/>
				</ButtonGroup>
				<ButtonGroup blur={false} variant={chromeButtonGroupVariant}>
					<ButtonGroupItem
						label={model.labels.selectDone}
						icon={<span className="icon-[mdi--check] size-3.5" aria-hidden="true" />}
						onClick={exitSelection}
					/>
				</ButtonGroup>
			</>
		) : null;

	return (
		<ThemeArchivedProjectsSettingsView
			labels={model.labels}
			projects={model.projects}
			section={SETTINGS_SECTION["archived-list"]}
			selected={model.selected}
			selecting={selecting}
			headerAction={headerAction}
			footerOverlay={footerOverlay}
			busy={model.busy}
			failedCount={model.failedCount}
			onUnarchive={(path) => void model.actions.unarchive(path)}
			onDelete={model.actions.delete}
			onToggleSelected={model.actions.toggleSelected}
		/>
	);
}
