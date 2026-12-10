import type { JSX, ReactNode } from "react";
import { Button } from "@tengen-agent/ui";
import type { SettingSectionMeta } from "./SettingChrome";

export interface ModelsProvidersSectionViewLabels {
	readonly localProviders: string;
	readonly addProvider: string;
	readonly noProvidersAdded: string;
}

export interface ModelsProvidersSectionViewProps {
	readonly section: SettingSectionMeta;
	readonly labels: ModelsProvidersSectionViewLabels;
	readonly showAddButton: boolean;
	readonly onStartAdd: () => void;
	readonly empty: boolean;
	readonly rows: ReactNode;
	readonly count?: number;
}

/**
 * 「AI 服务」section 壳层：标题行（含已配置计数与添加按钮）+ 独立服务商卡片列表。
 * 高亮定位所需的 data 属性保持与 SettingSection 同款。
 */
export function ModelsProvidersSectionView({
	section,
	labels,
	showAddButton,
	onStartAdd,
	empty,
	rows,
	count,
}: ModelsProvidersSectionViewProps): JSX.Element {
	return (
		<div className="mb-6 py-1.5" data-setting-section-highlight-target={section.id}>
			<div className="mb-3 flex items-center justify-between gap-3 px-4">
				<div className="flex items-center gap-2">
					<h2 id={section.id} className="text-[13px] font-medium text-foreground">
						{labels.localProviders}
					</h2>
					{typeof count === "number" && count > 0 && (
						<span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
							{count}
						</span>
					)}
				</div>
				{showAddButton && (
					<Button variant="field" onClick={onStartAdd}>
						<span className="icon-[solar--add-linear] h-3.5 w-3.5" aria-hidden="true" />
						{labels.addProvider}
					</Button>
				)}
			</div>
			<div className="flex flex-col gap-2.5" data-setting-section-id={section.id}>
				{empty && (
					<div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border/70 bg-card/40 px-5 py-8 text-center">
						<p className="text-[12px] text-muted-foreground">{labels.noProvidersAdded}</p>
						{showAddButton && (
							<Button variant="primary" size="sm" onClick={onStartAdd}>
								<span className="icon-[solar--add-linear] h-3.5 w-3.5" aria-hidden="true" />
								{labels.addProvider}
							</Button>
						)}
					</div>
				)}
				{rows}
			</div>
		</div>
	);
}
