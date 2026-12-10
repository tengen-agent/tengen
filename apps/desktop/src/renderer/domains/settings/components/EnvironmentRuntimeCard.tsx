import { Button } from "@shared/components/ui/button";
import { cn } from "@shared/lib/utils";
import { SettingRow } from "@tengen-agent/theme-ui/settings";
import { Fragment } from "react";
import type { EnvironmentRuntimeCardModel, EnvironmentSettingsModel } from "./useEnvironmentSettingsModel";

export interface EnvironmentRuntimeCardProps {
	border: boolean;
	card: EnvironmentRuntimeCardModel;
	labels: EnvironmentSettingsModel["labels"]["runtime"];
	onCancel: () => void;
	onInstall: () => void;
	onUninstall: () => void;
}

/** Node.js / Python 卡片：生效来源、版本与路径，以及安装、修复、卸载私有版的操作。 */
export function EnvironmentRuntimeCard({
	border,
	card,
	labels,
	onCancel,
	onInstall,
	onUninstall,
}: EnvironmentRuntimeCardProps): JSX.Element {
	const installing = card.operation === "install";
	const uninstalling = card.operation === "uninstall";
	const primaryIcon = installing
		? "icon-[solar--refresh-linear] animate-spin"
		: card.primaryAction === "install"
			? "icon-[solar--download-minimalistic-linear] text-muted-foreground"
			: "icon-[solar--restart-linear] text-muted-foreground";
	const primaryLabel = installing
		? labels.installing
		: card.primaryAction === "install"
			? labels.install
			: labels.repair;
	const hasActions = card.primaryAction !== null || card.canUninstall;

	return (
		<div
			role="group"
			aria-label={card.name}
			aria-busy={card.operation !== null}
			className={cn(border && "border-b border-border")}
		>
			<SettingRow title={card.name} description={card.description} border={false}>
				<div className="flex items-center gap-1.5">
					<span
						aria-hidden="true"
						className={cn(
							"h-4 w-4",
							card.ready
								? "icon-[solar--check-circle-linear] text-emerald-500"
								: "icon-[solar--danger-triangle-linear] text-amber-500",
						)}
					/>
					<span className={cn("text-[12px]", card.ready ? "text-emerald-500" : "text-amber-500")}>
						{card.stateText}
					</span>
				</div>
			</SettingRow>
			<div className="space-y-2 px-4 pb-3 text-[12px] text-muted-foreground">
				<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
					{card.details.map((detail) => (
						<Fragment key={detail.label}>
							<dt>{detail.label}</dt>
							<dd className="truncate font-mono text-foreground" title={detail.value}>
								{detail.value}
							</dd>
						</Fragment>
					))}
				</dl>
				{card.hint && <p className="leading-relaxed">{card.hint}</p>}
				{card.notice && (
					<p role="status" className={cn("leading-relaxed", card.notice.tone === "success" && "text-emerald-500")}>
						{card.notice.text}
					</p>
				)}
				{hasActions && (
					<div className="flex flex-wrap items-center gap-2 pt-1">
						{card.primaryAction && (
							<Button variant="field" type="button" disabled={card.disabled} onClick={onInstall}>
								<span aria-hidden="true" className={cn("h-3.5 w-3.5", primaryIcon)} />
								{primaryLabel}
							</Button>
						)}
						{installing && (
							<Button variant="ghost" type="button" disabled={card.cancelling} onClick={onCancel}>
								<span aria-hidden="true" className="icon-[solar--close-circle-linear] h-3.5 w-3.5" />
								{card.cancelling ? labels.cancelling : labels.cancel}
							</Button>
						)}
						{card.canUninstall && !installing && (
							<Button variant="destructive" type="button" disabled={card.disabled} onClick={onUninstall}>
								<span
									aria-hidden="true"
									className={cn(
										"h-3.5 w-3.5",
										uninstalling
											? "icon-[solar--refresh-linear] animate-spin"
											: "icon-[solar--trash-bin-trash-linear]",
									)}
								/>
								{uninstalling ? labels.uninstalling : labels.uninstall}
							</Button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
