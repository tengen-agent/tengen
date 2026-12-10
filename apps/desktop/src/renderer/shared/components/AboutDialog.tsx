import { AboutDialogView } from "@tengen-agent/theme-ui/overlays";
import { createPortal } from "react-dom";
import { useAboutDialogModel } from "./useAboutDialogModel";

/** 左上角品牌菜单 / macOS 系统菜单 › 关于：独立的关于项目弹窗，不进入设置页。 */
export function AboutDialog(): JSX.Element | null {
	const model = useAboutDialogModel();
	if (typeof document === "undefined") return null;
	// Portal 到 body，避免被 AppFrame（`isolate`）层叠上下文困住。
	return createPortal(<AboutDialogView {...model} />, document.body);
}
