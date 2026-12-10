import { useThemeComponent } from "@tengen-agent/theme-sdk";
import { createPortal } from "react-dom";
import { useFilePreviewDialogModel } from "../hooks/useFilePreviewDialogModel";
import { FilePreviewDialogView } from "./FilePreviewDialogView";

export function FilePreviewDialog(): JSX.Element | null {
	const model = useFilePreviewDialogModel();
	const ThemedFilePreviewDialogView = useThemeComponent("root.filePreviewDialogView", FilePreviewDialogView);
	if (typeof document === "undefined") return null;
	// Portal 到 body，确保 z-[110] 的灯箱能盖过挂在 body 上的 SettingsModal 与 UpdateRestartDialog。
	return createPortal(<ThemedFilePreviewDialogView {...model} />, document.body);
}
