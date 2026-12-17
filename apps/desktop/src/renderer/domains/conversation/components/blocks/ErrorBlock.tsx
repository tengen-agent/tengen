import { openSettingsModal, type ErrorBlock } from "@shared/store/atoms";
import { ErrorBlockView as ThemeErrorBlockView } from "@tengen-agent/theme-ui/chat/MessageBlockSegmentsView";
import { useTranslation } from "react-i18next";
import { useFailureRecoveryEntry } from "../../conversation-view/failure-recovery";
import type { ChatErrorKind } from "../../services/classifyChatError";
import { useExpansion } from "../message-list/expansionStore";
import { errorDiagnostics } from "./error-diagnostics";

/** 每类错误的图标。中性表意，不用红色警报。 */
const ICON_BY_KIND: Record<ChatErrorKind, string> = {
	rate_limit: "icon-[mdi--timer-sand]",
	quota: "icon-[mdi--battery-alert-variant-outline]",
	network: "icon-[mdi--wifi-off]",
	auth: "icon-[mdi--key-outline]",
	server: "icon-[mdi--server-network-off]",
	gateway: "icon-[solar--server-linear]",
	gateway_timeout: "icon-[solar--clock-circle-linear]",
	upstream: "icon-[solar--server-linear]",
	timeout: "icon-[solar--clock-circle-linear]",
	protocol: "icon-[solar--danger-circle-linear]",
	unknown: "icon-[mdi--alert-circle-outline]",
};

/**
 * 仅鉴权错误提供模型设置入口，网关故障不引导用户修改本地配置。
 */
const ACTION_BY_KIND = {
	auth: { tab: "models", labelKey: "messageList.errorBlock.kinds.auth.action" },
} as const satisfies Partial<Record<ChatErrorKind, { tab: string; labelKey: string }>>;

interface ErrorBlockProps {
	block: ErrorBlock;
	exportMode?: boolean;
}

export function ErrorBlockView({ block, exportMode = false }: ErrorBlockProps): JSX.Element {
	const { t } = useTranslation("chat");
	const [expanded, toggleExpanded] = useExpansion(`error-detail:${block.id}`);
	const recovery = useFailureRecoveryEntry("error-block", block.id);

	const kind = block.kind;
	const action = kind === "auth" ? ACTION_BY_KIND[kind] : undefined;
	// 优先采用运行时的实际次数（含 0），仅旧历史回退到连续失败推算值。
	const attempts = block.details?.retryAttempts ?? block.attempts;
	const note = attempts
		? t("messageList.errorBlock.retriedNote", { count: attempts })
		: block.repeated && block.repeated > 1
			? t("messageList.errorBlock.repeatedNote", { count: block.repeated })
			: undefined;
	const { diagnostics, copyDiagnostics } = errorDiagnostics(t, block.details);

	return (
		<ThemeErrorBlockView
			iconClass={ICON_BY_KIND[kind]}
			detail={block.text}
			diagnostics={diagnostics}
			copyDiagnostics={copyDiagnostics}
			expanded={expanded}
			onToggleExpanded={toggleExpanded}
			exportMode={exportMode}
			action={
				!exportMode && action
					? {
							label: t(action.labelKey),
							onClick: () => openSettingsModal({ tab: action.tab }),
						}
					: undefined
			}
			primaryAction={
				!exportMode && recovery.offered
					? {
							label: t("messageList.errorBlock.resume"),
							pendingLabel: t("messageList.errorBlock.resuming"),
							title: recovery.disabled
								? t(recovery.busy ? "messageList.errorBlock.resumeBusy" : "messageList.errorBlock.resumeUnavailable")
								: t("messageList.errorBlock.resumeTitle"),
							disabled: recovery.disabled,
							pending: recovery.pending,
							onClick: recovery.run,
						}
					: undefined
			}
			labels={{
				title: t(`messageList.errorBlock.kinds.${kind}.title`),
				hint: t(`messageList.errorBlock.kinds.${kind}.hint`),
				note,
				showDetail: t("messageList.errorBlock.showDetail"),
				hideDetail: t("messageList.errorBlock.hideDetail"),
				copy: t("messageList.errorBlock.copyDiagnostics"),
				copied: t("messageList.copyButton.copied"),
			}}
		/>
	);
}
