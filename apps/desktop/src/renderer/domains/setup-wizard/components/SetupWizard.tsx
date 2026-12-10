import { createPortal } from "react-dom";
import { useSetupWizard } from "../hooks/useSetupWizard";
import { SetupWizardView } from "./SetupWizardView";

export function SetupWizard(): JSX.Element | null {
	const model = useSetupWizard();
	if (typeof document === "undefined") return null;
	// Portal 到 body，避免从 SettingsModal 启动引导时被 AppFrame（`isolate`）层叠上下文遮挡。
	return createPortal(<SetupWizardView model={model} />, document.body);
}
