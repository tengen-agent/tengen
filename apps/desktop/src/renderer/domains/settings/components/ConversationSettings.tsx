import { modKey } from "@shared/lib/platform";
import {
	chatDisplayPreferencesAtom,
	type ChatSendKey,
	type ProcessDisplayMode,
} from "@shared/store/atoms";
import { SettingRow, SettingSection } from "@tengen-agent/theme-ui/settings";
import { SegmentedControl, type SegmentedControlItem } from "@tengen-agent/theme-ui/shared";
import { Switch } from "@tengen-agent/ui";
import { useAtom } from "jotai";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SETTINGS_SECTION } from "../registry";

const displaySection = SETTINGS_SECTION["conversation-display"];

export function ConversationSettings(): JSX.Element {
	const { t } = useTranslation("settings");
	const [preferences, updatePreferences] = useAtom(chatDisplayPreferencesAtom);

	const processModeItems = useMemo<SegmentedControlItem<ProcessDisplayMode>[]>(
		() => [
			{ key: "flat", label: t("conversationDisplay.processModes.flat") },
			{ key: "key_tools", label: t("conversationDisplay.processModes.keyTools") },
			{ key: "collapsed", label: t("conversationDisplay.processModes.collapsed") },
		],
		[t],
	);

	const sendKeyItems = useMemo<SegmentedControlItem<ChatSendKey>[]>(
		() => [
			{ key: "enter", label: t("conversationDisplay.sendKeys.enter") },
			{ key: "mod+enter", label: t("conversationDisplay.sendKeys.modEnter", { mod: modKey }) },
		],
		[t],
	);

	const showAutoCollapseGroups = preferences.processDisplayMode !== "flat";

	return (
		<SettingSection
			section={displaySection}
			title={t("conversationDisplay.sectionTitle")}
			description={t("conversationDisplay.sectionDescription")}
		>
			<SettingRow
				title={t("conversationDisplay.showThinking")}
				description={t("conversationDisplay.showThinkingDesc")}
			>
				<Switch
					aria-label={t("conversationDisplay.showThinking")}
					checked={preferences.showThinking}
					onCheckedChange={(checked) => updatePreferences({ showThinking: checked })}
				/>
			</SettingRow>

			{preferences.showThinking ? (
				<div className="bg-muted/20 pl-5">
					<SettingRow
						title={t("conversationDisplay.autoCollapseThinking")}
						description={t("conversationDisplay.autoCollapseThinkingDesc")}
					>
						<Switch
							aria-label={t("conversationDisplay.autoCollapseThinking")}
							checked={preferences.autoCollapseThinking}
							onCheckedChange={(checked) => updatePreferences({ autoCollapseThinking: checked })}
						/>
					</SettingRow>
				</div>
			) : null}

			<SettingRow
				title={t("conversationDisplay.processDisplay")}
				description={t("conversationDisplay.processDisplayDesc")}
			>
				<SegmentedControl
					items={processModeItems}
					value={preferences.processDisplayMode}
					onChange={(mode) => updatePreferences({ processDisplayMode: mode })}
				/>
			</SettingRow>

			{showAutoCollapseGroups ? (
				<div className="bg-muted/20 pl-5">
					<SettingRow
						title={t("conversationDisplay.autoCollapseCompletedGroups")}
						description={t("conversationDisplay.autoCollapseCompletedGroupsDesc")}
					>
						<Switch
							aria-label={t("conversationDisplay.autoCollapseCompletedGroups")}
							checked={preferences.autoCollapseCompletedGroups}
							onCheckedChange={(checked) => updatePreferences({ autoCollapseCompletedGroups: checked })}
						/>
					</SettingRow>
				</div>
			) : null}

			<SettingRow
				title={t("conversationDisplay.autoCollapseLongCommandOutput")}
				description={t("conversationDisplay.autoCollapseLongCommandOutputDesc")}
			>
				<Switch
					aria-label={t("conversationDisplay.autoCollapseLongCommandOutput")}
					checked={preferences.autoCollapseLongCommandOutput}
					onCheckedChange={(checked) => updatePreferences({ autoCollapseLongCommandOutput: checked })}
				/>
			</SettingRow>

			<SettingRow
				title={t("conversationDisplay.smoothStreaming")}
				description={t("conversationDisplay.smoothStreamingDesc")}
			>
				<Switch
					aria-label={t("conversationDisplay.smoothStreaming")}
					checked={preferences.smoothStreaming}
					onCheckedChange={(checked) => updatePreferences({ smoothStreaming: checked })}
				/>
			</SettingRow>

			<SettingRow
				title={t("conversationDisplay.showContextPercent")}
				description={t("conversationDisplay.showContextPercentDesc")}
			>
				<Switch
					aria-label={t("conversationDisplay.showContextPercent")}
					checked={preferences.showContextPercent}
					onCheckedChange={(checked) => updatePreferences({ showContextPercent: checked })}
				/>
			</SettingRow>

			<SettingRow
				title={t("conversationDisplay.sendKey")}
				description={
					preferences.sendKey === "mod+enter"
						? t("conversationDisplay.sendKeyDescModEnter", { mod: modKey })
						: t("conversationDisplay.sendKeyDescEnter")
				}
				border={false}
			>
				<SegmentedControl
					items={sendKeyItems}
					value={preferences.sendKey}
					onChange={(sendKey) => updatePreferences({ sendKey })}
				/>
			</SettingRow>
		</SettingSection>
	);
}
