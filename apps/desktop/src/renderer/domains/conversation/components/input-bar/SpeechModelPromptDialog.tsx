import { formatSpeechModelSize, SpeechModelControls } from "@shared/components/SpeechModelControls";
import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { useTranslation } from "react-i18next";
import type { SpeechModelPromptModel } from "./types";

/**
 * 点击麦克风时模型尚未就绪的提示：说明体积、用途与离线特性，用户确认后才开始下载。
 * 关闭对话框不会中断下载；下载完成后由用户再次点击麦克风开始录音。
 */
export function SpeechModelPromptDialog({ prompt }: { readonly prompt: SpeechModelPromptModel }): JSX.Element {
	const { t } = useTranslation("chat");
	const { state } = prompt;

	return (
		<Dialog open={prompt.open} onOpenChange={prompt.onOpenChange}>
			<DialogContent className="sm:max-w-[440px]">
				<DialogHeader>
					<DialogTitle>{t("speechModel.dialog.title")}</DialogTitle>
					<DialogDescription>
						{t("speechModel.dialog.description", {
							size: state ? formatSpeechModelSize(state.totalBytes) : "…",
						})}
					</DialogDescription>
				</DialogHeader>
				{state ? <SpeechModelControls state={state} onInstall={prompt.onInstall} onCancel={prompt.onCancel} /> : null}
				{state?.phase === "ready" ? (
					<p className="text-[12px] text-muted-foreground">{t("speechModel.dialog.readyHint")}</p>
				) : null}
				<DialogFooter>
					<Button variant="outline" type="button" onClick={() => prompt.onOpenChange(false)}>
						{t("speechModel.dialog.close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
