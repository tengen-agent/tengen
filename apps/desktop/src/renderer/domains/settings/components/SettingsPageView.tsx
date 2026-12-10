import { SettingsContent } from "./SettingsContent";
import { SettingsSidebar } from "./SettingsSidebar";
import type { SettingsPageModel } from "./types";

export interface SettingsPageViewProps {
	content: React.ReactNode;
	contentSurfaceRootClassName?: string;
	model: SettingsPageModel;
}

export function SettingsPageView({
	content,
	contentSurfaceRootClassName,
	model,
}: SettingsPageViewProps): JSX.Element {
	return (
		<div className="relative flex min-h-0 w-full flex-1 overflow-hidden">
			<SettingsSidebar model={model} />
			<SettingsContent rootClassName={contentSurfaceRootClassName}>{content}</SettingsContent>
		</div>
	);
}
