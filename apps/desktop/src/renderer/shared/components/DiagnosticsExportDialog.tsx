import { DiagnosticsExportDialogView } from "@tengen-agent/theme-ui/overlays";
import { createPortal } from "react-dom";
import { useDiagnosticsExportDialogModel } from "./useDiagnosticsExportDialogModel";

/** 设置 › 关于 › 导出诊断包：说明包里有什么，引导用户把它发给开发者（GitHub Issue 或私聊）。 */
export function DiagnosticsExportDialog(): JSX.Element | null {
	const model = useDiagnosticsExportDialogModel();
	if (typeof document === "undefined") return null;
	// Portal 到 body，避免从 SettingsModal 内触发时被 AppFrame（`isolate`）层叠上下文遮挡。
	return createPortal(<DiagnosticsExportDialogView {...model} />, document.body);
}
