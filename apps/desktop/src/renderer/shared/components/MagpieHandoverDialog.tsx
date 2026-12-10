import { MagpieHandoverDialogView } from "@tengen-agent/theme-ui/overlays";
import { ProviderIcon } from "@tengen-agent/theme-ui/shared";
import { useMagpieHandoverDialogModel } from "./useMagpieHandoverDialogModel";

const TENGEN_ICON_SRC = "./icon.png";

/** 升级后告诉老用户:Magpie 改由 Magpie 在其 Agents 页接入 Tengen。 */
export function MagpieHandoverDialog(): JSX.Element {
	const model = useMagpieHandoverDialogModel();
	return (
		<MagpieHandoverDialogView
			{...model}
			tengenIcon={<img src={TENGEN_ICON_SRC} alt="Tengen" draggable={false} className="size-full object-cover select-none" />}
			magpieIcon={<ProviderIcon symbol="magpie" className="size-10" />}
		/>
	);
}
