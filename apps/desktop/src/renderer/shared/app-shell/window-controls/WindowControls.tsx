import { useThemeComponent } from "@tengen-agent/theme-sdk";
import { useWindowControlsModel } from "@tengen-agent/theme-sdk/app-shell";
import { DefaultWindowControls } from "@tengen-agent/theme-ui/app-shell/DefaultWindowControls";
import type { WindowControlsProps } from "./types";

export { DefaultWindowControls } from "@tengen-agent/theme-ui/app-shell/DefaultWindowControls";

export function WindowControls(props: WindowControlsProps): JSX.Element {
	const model = useWindowControlsModel();
	const ThemeWindowControls = useThemeComponent("app.windowControls", DefaultWindowControls);
	return <ThemeWindowControls {...props} model={model} />;
}
