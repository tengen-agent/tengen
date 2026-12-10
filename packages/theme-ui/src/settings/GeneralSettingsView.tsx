import type { JSX, ReactNode } from "react";
import { Button } from "@tengen-agent/ui";
import { MotionSelect } from "./MotionSelect";
import { SettingRow, SettingSection, type SettingSectionMeta } from "./SettingChrome";
import { NotificationSettingsView, type NotificationSettingsViewProps } from "./NotificationSettingsView";

export interface GeneralSettingsViewLabels {
	readonly title: string;
	readonly sections: {
		readonly basics: string;
	};
	readonly workspaceTitle: string;
	readonly workspaceDescription: string;
	readonly sandboxTitle: string;
	readonly sandboxDescription: string;
	readonly linkOpenTarget: string;
	readonly linkOpenTargetDescription: string;
	readonly linkOpenTargetBuiltin: string;
	readonly linkOpenTargetSystem: string;
	readonly startAppGuide: string;
	readonly startAppGuideDescription: string;
	readonly startAppGuideAction: string;
	readonly fullAccess: string;
	readonly useSandbox: string;
	readonly reset: string;
}

export interface GeneralTerminalShellOption {
	readonly value: string;
	readonly label: string;
	readonly title?: string;
}

export interface GeneralTerminalShellSettingProps {
	readonly title: string;
	readonly description: string;
	readonly value: string;
	readonly options: readonly GeneralTerminalShellOption[];
	readonly onChange: (value: string) => void;
}

export interface GeneralSettingsViewProps {
	readonly labels: GeneralSettingsViewLabels;
	readonly sections: {
		readonly basics: SettingSectionMeta;
		readonly notifications: SettingSectionMeta;
	};
	readonly workspacePath: string;
	readonly onSelectWorkspace: () => void;
	readonly onResetWorkspace: () => void;
	readonly executionMode: string;
	readonly onExecutionModeChange: (mode: string) => void;
	readonly sandboxUnavailableReason: string | null;
	/** 对话里网址链接的默认打开位置。 */
	readonly linkOpenTarget: "builtin" | "system";
	readonly onLinkOpenTargetChange: (target: "builtin" | "system") => void;
	/** 内置终端默认 Shell 选择（仅在探测到本机可用终端时展示）。 */
	readonly terminalShell?: GeneralTerminalShellSettingProps;
	readonly notifications: Omit<NotificationSettingsViewProps, "section">;
	readonly onStartAppGuide: () => void;
	/** 网络代理区块，由宿主注入（需要读 models.json 的服务商列表）。 */
	readonly networkSection?: ReactNode;
}

/**
 * Settings general page layout. Host chrome uses `@tengen-agent/ui` primitives (not desktop components/ui).
 *
 * Grouped into 3 sections:
 * - basics: workspace, sandbox, link target, terminal shell, setup guide
 * - notifications: system notification & sound
 * - network: 应用代理（宿主注入）
 */
export function GeneralSettingsView({
	labels,
	sections,
	workspacePath,
	onSelectWorkspace,
	onResetWorkspace,
	executionMode,
	onExecutionModeChange,
	sandboxUnavailableReason,
	linkOpenTarget,
	onLinkOpenTargetChange,
	terminalShell,
	notifications,
	onStartAppGuide,
	networkSection,
}: GeneralSettingsViewProps): JSX.Element {
	return (
		<div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-4">
			<h1 className="mb-6 text-[20px] font-bold text-foreground">{labels.title}</h1>

			<SettingSection title={labels.sections.basics} section={sections.basics}>
				<SettingRow title={labels.workspaceTitle} description={labels.workspaceDescription}>
					<div className="flex items-center gap-2">
						<Button variant="field"
							type="button"
							onClick={onSelectWorkspace}
						>
							<span className="icon-[mdi--folder-outline] h-3.5 w-3.5 shrink-0 text-muted-foreground" />
							<span className="max-w-[180px] truncate">{workspacePath}</span>
							<span className="icon-[mdi--chevron-down] h-3.5 w-3.5 shrink-0 text-muted-foreground" />
						</Button>
						<button
							type="button"
							onClick={onResetWorkspace}
							className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							title={labels.reset}
						>
							<span className="icon-[mdi--restore] h-3.5 w-3.5" />
						</button>
					</div>
				</SettingRow>
				<SettingRow title={labels.sandboxTitle} description={labels.sandboxDescription}>
					<MotionSelect
						value={executionMode}
						onValueChange={onExecutionModeChange}
						options={[
							{ value: "full-access", label: labels.fullAccess },
							{
								value: "sandbox",
								label: labels.useSandbox,
								disabled: Boolean(sandboxUnavailableReason),
								title: sandboxUnavailableReason ?? undefined,
							},
						]}
					/>
				</SettingRow>
				<SettingRow
					title={labels.linkOpenTarget}
					description={labels.linkOpenTargetDescription}
				>
					<MotionSelect
						value={linkOpenTarget}
						onValueChange={(value) => onLinkOpenTargetChange(value === "system" ? "system" : "builtin")}
						options={[
							{ value: "builtin", label: labels.linkOpenTargetBuiltin },
							{ value: "system", label: labels.linkOpenTargetSystem },
						]}
					/>
				</SettingRow>
				{terminalShell && terminalShell.options.length > 0 ? (
					<SettingRow title={terminalShell.title} description={terminalShell.description}>
						<MotionSelect
							aria-label={terminalShell.title}
							value={terminalShell.value}
							onValueChange={terminalShell.onChange}
							options={terminalShell.options}
						/>
					</SettingRow>
				) : null}
				<SettingRow title={labels.startAppGuide} description={labels.startAppGuideDescription} border={false}>
					<Button variant="field" onClick={onStartAppGuide}>
						{labels.startAppGuideAction}
					</Button>
				</SettingRow>
			</SettingSection>

			<NotificationSettingsView {...notifications} section={sections.notifications} />

			{networkSection}
		</div>
	);
}
