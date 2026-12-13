import { Button } from "@shared/components/ui/button";
import { cn } from "@shared/lib/utils";
import { EnvironmentGitRowView, EnvironmentShellRowView, SettingSection, SettingsPageShellView } from "@tengen-agent/theme-ui/settings";
import { SettingsAiAssist } from "../ai-assist";
import { SETTINGS_SECTION } from "../registry";
import type {EnvironmentShellModel} from "./useEnvironmentShellModel";
import {EnvironmentShellDialog} from "./EnvironmentShellDialog";
import { EnvironmentRuntimeCard } from "./EnvironmentRuntimeCard";
import type { EnvironmentSettingsModel } from "./useEnvironmentSettingsModel";

export interface EnvironmentSettingsViewProps {
	model: EnvironmentSettingsModel;
 shell: EnvironmentShellModel;
}

export function EnvironmentSettingsView({ model, shell }: EnvironmentSettingsViewProps): JSX.Element {
	const { actions, labels, runtimes, status } = model;
	const loading = <div className="px-5 py-4 text-[12px] text-muted-foreground">{labels.loading}</div>;

	return (
		<SettingsPageShellView
			title={labels.title}
			description={labels.description}
			headerAction={<SettingsAiAssist tabId="environment" />}
		>
			{model.error && (
				<div
					role="alert"
					className="mb-4 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-[12px] text-destructive"
				>
					{model.error}
				</div>
			)}

			<SettingSection
				section={SETTINGS_SECTION["environment-runtime"]}
				title={
					<div className="flex items-center justify-between gap-3">
						<span>{labels.sections.runtime}</span>
						<Button
							variant="field"
							type="button"
							disabled={!model.canRedetect}
							onClick={() => void actions.redetect()}
						>
							<span
								aria-hidden="true"
								className={cn(
									"icon-[solar--refresh-linear] h-3.5 w-3.5 text-muted-foreground",
									model.detecting && "animate-spin",
								)}
							/>
							{model.detecting ? labels.runtime.detecting : labels.runtime.redetect}
						</Button>
					</div>
				}
			>
				{runtimes
					? runtimes.map((card, index) => (
							<EnvironmentRuntimeCard
								key={card.kind}
								border={index < runtimes.length - 1}
								card={card}
								labels={labels.runtime}
								onCancel={() => void actions.cancelInstall(card.kind)}
								onInstall={() => void actions.install(card.kind)}
								onUninstall={() => actions.requestUninstall(card.kind)}
							/>
						))
					: loading}
			</SettingSection>

			<SettingSection title={labels.sections.tools} section={SETTINGS_SECTION["environment-tools"]}>
				{status ? (
					<EnvironmentGitRowView
						{...model.git}
						labels={labels.git}
						status={status.git}
						onCopyCommand={(command) => void actions.copyGitCommand(command)}
						onInstall={() => void actions.installGit()}
						onOpenDownload={actions.openGitDownload}
						onRedetect={() => void actions.redetect()}
					/>
				) : (
					loading
				)}
 <EnvironmentShellRowView labels={shell.labels} loading={shell.loading || shell.saving} current={shell.current} onChange={shell.actions.openPicker} onClear={()=>void shell.actions.choose(null)}/>
 {shell.error && !shell.pickerOpen && <p role="alert" className="px-5 pb-3 text-[12px] text-destructive">{shell.error}</p>}
 </SettingSection>
 {shell.pickerOpen && <EnvironmentShellDialog model={shell}/>}
 </SettingsPageShellView>
	);
}
