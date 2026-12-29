import { Button } from "@shared/components/ui/button";
import { useTranslation } from "react-i18next";
import { type SubagentBinding, useSubagentRecovery } from "../hooks/useSubagentRecovery";

export function SubagentResumeButton(binding: SubagentBinding) {
	const { t } = useTranslation("chat");
	const { resume, disabled, pending, failed } = useSubagentRecovery(binding);
	return (
		<div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
			{failed && <span role="alert" className="text-[12px] text-destructive">{t("subagentCard.resumeFailed")}</span>}
			<Button
				type="button"
				size="sm"
				variant="ghost"
				disabled={disabled}
				title={t(disabled && !pending ? "messageList.errorBlock.resumeUnavailable" : "messageList.errorBlock.resumeTitle")}
				onClick={() => void resume()}
			>
				<span aria-hidden="true" className="icon-[solar--play-linear] size-3.5" />
				{t(pending ? "messageList.errorBlock.resuming" : "messageList.errorBlock.resume")}
			</Button>
		</div>
	);
}
