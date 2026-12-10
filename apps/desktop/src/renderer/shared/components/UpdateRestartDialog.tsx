import { useThemeComponent } from "@tengen-agent/theme-sdk";
import { createPortal } from "react-dom";
import { UpdateRestartDialogView } from "./UpdateRestartDialogView";
import { useUpdateRestartDialogModel } from "./useUpdateRestartDialogModel";

export function UpdateRestartDialog(): JSX.Element | null {
	const model = useUpdateRestartDialogModel();
	const ThemedUpdateRestartDialogView = useThemeComponent(
		"root.updateRestartDialogView",
		UpdateRestartDialogView,
	);
	if (typeof document === "undefined") return null;
	// Portal 到 body，避免被 AppFrame（`isolate`）层叠上下文困住而被挂在 body 上的 SettingsModal 遮挡。
	return createPortal(<ThemedUpdateRestartDialogView {...model} />, document.body);
}
