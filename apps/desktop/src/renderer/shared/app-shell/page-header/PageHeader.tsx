import { useThemeRegion } from "@tengen-agent/theme-sdk";
import { usePageHeaderModel } from "@tengen-agent/theme-sdk/app-shell";
import { DefaultPageHeader } from "@tengen-agent/theme-ui/app-shell/DefaultPageHeader";
import { WindowControls } from "@shared/app-shell/window-controls";
import type { PageHeaderProps } from "./types";

export { DefaultPageHeader } from "@tengen-agent/theme-ui/app-shell/DefaultPageHeader";

export function PageHeader(props: PageHeaderProps): JSX.Element {
	const model = usePageHeaderModel(props);
	const ThemePageHeader = useThemeRegion("app.pageHeader");
	if (ThemePageHeader) {
		return <ThemePageHeader {...props} model={model} />;
	}
	return <DefaultPageHeader {...props} model={model} windowControls={<WindowControls />} />;
}
