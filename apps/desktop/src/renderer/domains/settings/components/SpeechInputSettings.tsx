import { formatSpeechModelSize, SpeechModelControls } from "@shared/components/SpeechModelControls";
import { useSpeechModel } from "@shared/hooks/useSpeechModel";
import { isWindows } from "@shared/lib/platform";
import {
	isSpeechModelAvailable,
	resolveSpeechButtonVisible,
	speechButtonVisibilityAtom,
} from "@shared/store/atoms";
import { SettingRow, SettingSection } from "@tengen-agent/theme-ui/settings";
import { Switch } from "@tengen-agent/ui";
import { useAtom } from "jotai";
import { useTranslation } from "react-i18next";
import { isSpeechInputBuildEnabled } from "@/shared/feature-flags";

const SPEECH_MODEL_SECTION = { id: "environment-speech-model" } as const;

/**
 * 设置 → 环境 中的「离线语音模型」区段：查看安装状态、下载、取消、重试或移除。
 * 仅在启用语音能力的 Windows x64 构建中出现；打开页面只读取本地状态，不会联网。
 */
export function SpeechInputSettings(): JSX.Element | null {
	const { t } = useTranslation("chat");
	const enabled = isSpeechInputBuildEnabled() && isWindows;
	const model = useSpeechModel(enabled);
	const [visibility, setVisibility] = useAtom(speechButtonVisibilityAtom);
	const state = model.state;
	if (!enabled || !state?.supported) return null;
	const showButton = resolveSpeechButtonVisible(visibility, state);

	return (
		<div className="mx-auto w-full max-w-[680px] px-8 pb-4">
			<SettingSection section={SPEECH_MODEL_SECTION} title={t("speechModel.section")}>
				<SettingRow
					title={t("speechModel.showInInputBar.title")}
					description={t("speechModel.showInInputBar.description")}
				>
					<Switch
						aria-label={t("speechModel.showInInputBar.title")}
						checked={showButton}
						onCheckedChange={(checked) => {
							if (!checked) {
								setVisibility("hide");
								return;
							}
							setVisibility(isSpeechModelAvailable(state) ? "auto" : "show");
						}}
					/>
				</SettingRow>
				<SettingRow
					title={t("speechModel.title")}
					description={t("speechModel.description", { size: formatSpeechModelSize(state.totalBytes) })}
					border={false}
				>
					<SpeechModelControls
						state={state}
						onInstall={model.install}
						onCancel={model.cancel}
						onRemove={model.remove}
					/>
				</SettingRow>
				{model.actionFailed ? (
					<p role="alert" className="border-t border-border px-4 py-2 text-[12px] text-destructive">
						{t("speechModel.errors.action")}
					</p>
				) : null}
			</SettingSection>
		</div>
	);
}
