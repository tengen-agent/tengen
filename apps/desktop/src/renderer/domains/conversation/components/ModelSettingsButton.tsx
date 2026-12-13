import { Button } from "@shared/components/ui/button";
import { openSettingsModal } from "@shared/store/atoms";
import { useTranslation } from "react-i18next";

export function ModelSettingsButton({ onClose }: { readonly onClose: () => void }): JSX.Element {
	const { t } = useTranslation("common");
	const label = t("modelSelect.openSettings");
	return (
		<Button
			type="button"
			variant="ghost"
			size="icon-xs"
			aria-label={label}
			title={label}
			className="no-drag"
			onClick={() => {
				onClose();
				openSettingsModal({ tab: "models" });
			}}
		>
			<span aria-hidden="true" className="icon-[solar--settings-linear] size-3.5" />
		</Button>
	);
}
