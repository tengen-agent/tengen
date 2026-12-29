import { InputBarToolbar } from "./InputBarToolbarActions";
import { InputBarModelAction } from "./InputBarToolbar";
import { PluginComposerActions } from "./PluginComposerActions";
import { useBottomPanelPills } from "@domains/bottom-panel/hooks/useBottomPanelPills";
import { pathBasename, toTengenFileUrl } from "@shared/lib/utils";
import { browserCapturesAtom, currentScenarioAtom } from "@shared/store/atoms";
import type { InputBarContextMenuViewProps } from "@tengen-agent/theme-ui/chat";
import { useAtomValue } from "jotai";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { InputBar } from "../InputBar";
import type { ActiveActionCapsule } from "./ActiveActionCapsules";
import type {
	ConnectedInputBarProps,
	InputBarDrawerItem,
	InputBarGoalModel,
	InputBarModel,
	InputBarTodoModel,
} from "./types";
import { useInputBarAttachmentModel } from "./useInputBarAttachmentModel";
import { useInputBarBackgroundTasksModel } from "./useInputBarBackgroundTasksModel";
import { useInputBarContextMenuModel } from "./useInputBarContextMenuModel";
import {
	useInputBarDraftSource,
	useInputBarInteractionSource,
	useInputBarQueueSource,
	useInputBarSessionSource,
	useInputBarTodoSource,
} from "./useInputBarSources";
import { useInlinePromptSuggestion } from "./useInlinePromptSuggestion";
import { useInputBarTriggerModel } from "./useInputBarTriggerModel";
import { useSpeechInput } from "./useSpeechInput";
import { useSessionDropZoneModel } from "../../hooks/useSessionDropZoneModel";
import { useInputActionBarModel } from "../useInputActionBarModel";
import { useConversationModeSelectorModel } from "../../hooks/useConversationModeSelectorModel";
import { useDefaultContextRingModel } from "../../hooks/useContextRingModel";
import { useDefaultExecutionModeSelectorModel } from "../../hooks/useExecutionModeSelectorModel";
import { usePlanModeModel } from "../../hooks/usePlanModeModel";
import { useGoalModeModel } from "../../hooks/useGoalModeModel";

/** 普通 Chat 的默认配方；每项能力由独立 source/model 提供，其他 Connector 可自行取舍。 */
export const DefaultInputBarConnector = memo(function DefaultInputBarConnector(props: ConnectedInputBarProps): JSX.Element {
	const { t } = useTranslation("chat");
	const session = useInputBarSessionSource(props.cwdOverride);
	const draft = useInputBarDraftSource();
	const captures = useAtomValue(browserCapturesAtom);
	const runtimeId = session.activeSession?.runtimeId;
	const runtimeIds = useMemo(() => (runtimeId ? [runtimeId] : []), [runtimeId]);
	const activityWorkspaceId = props.activityWorkspaceId ?? session.activeSession?.cwd ?? runtimeId;
	const interactions = useInputBarInteractionSource(runtimeId);
	const inlineSuggestion = useInlinePromptSuggestion({
		runtimeId,
		hasSession: session.hasSession,
		isStreaming: session.isStreaming,
		placeholderVisible: session.placeholderVisible,
	});
	const firstSuggestion = inlineSuggestion.visible ? inlineSuggestion.suggestion : undefined;
	const queue = useInputBarQueueSource(runtimeId);
	const todoItems = useInputBarTodoSource(runtimeId);
	const currentScenario = useAtomValue(currentScenarioAtom);
	const goalMode = useGoalModeModel(props.onSend);
	const goalVisible =
		currentScenario === null || currentScenario === "conversation" || currentScenario === "project";
	const composingGoal = goalVisible && goalMode.composing;
	const actionBar = useInputActionBarModel();
	const speechInput = useSpeechInput(session.hasSession);
	const executionModeModel = useDefaultExecutionModeSelectorModel();
	const planMode = usePlanModeModel();
	const conversationModeModel = useConversationModeSelectorModel({
		planMode,
		goalMode,
		disabled: !session.hasSession,
	});
	const contextUsageModel = useDefaultContextRingModel(true, Boolean(session.activeSession));
	const canSend = composingGoal
		? session.hasSession && !session.isStreaming && !session.isBlank && !goalMode.busy
		: session.hasSession &&
			!session.isStreaming &&
			(!session.isBlank || captures.length > 0 || Boolean(draft.appshotAttachment));
	const handleSend = useCallback(
		async (overrideText?: string, context?: Parameters<ConnectedInputBarProps["onSend"]>[1]): Promise<void> => {
			if (composingGoal) {
				await goalMode.submitDraft(overrideText, context);
				return;
			}
			await props.onSend(overrideText, context);
		},
		[composingGoal, goalMode.submitDraft, props.onSend],
	);
	const dropZone = useSessionDropZoneModel(session.effectiveCwd || undefined);
	const trigger = useInputBarTriggerModel({
		activeSession: session.activeSession,
		activityWorkspaceId,
		canSend: canSend,
		firstSuggestion: firstSuggestion,
		focusInputRequest: session.focusInputRequest,
		hasQueueItems: queue.items.length > 0,
		hasSession: session.hasSession,
		isEmpty: session.isBlank && captures.length === 0,
		isStreaming: session.isStreaming,
		onAbort: props.onAbort,
		onExpandedChange: props.onExpandedChange,
		onSend: handleSend,
	});
	const imageAttachments = useMemo(
		() => draft.imagePaths.map((path, index) => ({ path, name: pathBasename(path), url: toTengenFileUrl(path), label: t("inputBar.capsule.imageBadge", { index: index + 1 }) })),
		[draft.imagePaths, t],
	);
	const attachments = useInputBarAttachmentModel({
		activeRuntimeId: session.activeSession?.runtimeId,
		effectiveCwd: session.effectiveCwd,
		hasSession: session.hasSession,
		imageAttachments,
		setAppshotAttachment: draft.setAppshotAttachment,
		setFilePreview: draft.setFilePreview,
		setInputValue: draft.setInputValue,
		setMentionedFiles: draft.setMentionedFiles,
		setPendingMessageEdit: draft.setPendingMessageEdit,
		setPromptAttachment: draft.setPromptAttachment,
	});
	const contextMenuModel = useInputBarContextMenuModel({
		activeRuntimeId: session.activeSession?.runtimeId,
		hasSession: session.hasSession,
	});
	const activeActions = useMemo<ActiveActionCapsule[]>(
		() => [
			...actionBar.builtins
				.filter((builtin) => builtin.active)
				.map((builtin) => ({ id: builtin.id, label: builtin.label, icon: <span className={`${builtin.iconClass} h-3 w-3`} />, onToggle: builtin.onToggle })),
			...actionBar.items.filter((item) => item.active).map((item) => ({ id: item.id, label: item.label, icon: item.icon, onToggle: () => actionBar.actions.toggleItem(item.id) })),
		],
		[actionBar],
	);
	const hasCapsules = captures.length > 0 || imageAttachments.length > 0 || Boolean(draft.appshotAttachment) || Boolean(draft.pendingMessageEdit);
	const drawerItems = useMemo<InputBarDrawerItem[]>(() => {
		const items: InputBarDrawerItem[] = [];
		if (interactions.sandboxPermission) {
			items.push({ kind: "sandbox-permission", id: "sandbox-permission", label: t("inputBar.drawer.permissionLabel"), desc: t("inputBar.drawer.permissionDesc"), pulsing: true, request: interactions.sandboxPermission });
		}
		if (queue.items.length > 0 && session.activeSession) {
			const runtimeId = session.activeSession.runtimeId;
			items.push({ kind: "queue", id: "queue", label: t("inputBar.drawer.queueLabel"), desc: queue.paused ? t("inputBar.drawer.queuePausedDesc", { count: queue.items.length }) : t("inputBar.drawer.queueDesc", { count: queue.items.length }), pulsing: queue.paused, runtimeId, onSendNow: (id) => props.onSendQueued?.(runtimeId, id) });
		}
		return items;
	}, [props.onSendQueued, session.activeSession, queue.items.length, queue.paused, interactions.sandboxPermission, t]);
	const bottomPanelPills = useBottomPanelPills(props.workSurface ?? null);
	const todo = useMemo<InputBarTodoModel | null>(() => todoItems.length > 0 ? { items: todoItems, onOpenPanel: trigger.openTodoPanel } : null, [todoItems, trigger.openTodoPanel]);
	const backgroundTasks = useInputBarBackgroundTasksModel(runtimeIds, activityWorkspaceId);
	const goal = useMemo<InputBarGoalModel | null>(
		() =>
			goalVisible && goalMode.state
				? {
						state: goalMode.state,
						busy: goalMode.busy,
						onPause: goalMode.pause,
						onResume: goalMode.resume,
						onClear: goalMode.clear,
					}
				: null,
		[goalMode.busy, goalMode.clear, goalMode.pause, goalMode.resume, goalMode.state, goalVisible],
	);
	const defaultPlaceholders = useMemo(() => {
		const raw = t("inputBar.placeholder.defaults", { returnObjects: true });
		return (Array.isArray(raw) ? raw : []).filter((item): item is string => typeof item === "string" && item.length > 0);
	}, [t]);
	const placeholderModel = useMemo(() => {
		if (!session.hasSession) return { placeholderTexts: [t("inputBar.placeholder.noSession")], placeholderRotating: false };
		if (session.isStreaming) return { placeholderTexts: [t("inputBar.placeholder.thinking")], placeholderRotating: false };
		if (firstSuggestion) return { placeholderTexts: [t("inputBar.placeholder.suggestion", { suggestion: firstSuggestion })], placeholderRotating: false };
		return { placeholderTexts: defaultPlaceholders, placeholderRotating: defaultPlaceholders.length > 1 };
	}, [defaultPlaceholders, firstSuggestion, session.hasSession, session.isStreaming, t]);
	const labels = useMemo<InputBarModel["labels"]>(() => ({
		capsule: { removeDefault: t("inputBar.capsule.removeDefault"), removeImage: t("inputBar.capsule.removeImage"), removeTooltip: (path) => t("inputBar.capsule.removeTooltip", { path }), activeGroup: (count) => t("inputBar.capsule.activeGroup", { count }) },
		drawer: { expand: t("inputBar.drawer.expand"), collapse: t("inputBar.drawer.collapse") },
		permission: { deny: t("inputBar.permission.deny"), allow: t("inputBar.permission.allow"), allowSession: t("inputBar.permission.allowSession") },
		toolbar: { skills: t("inputBar.toolbar.skills"), addImage: t("inputBar.toolbar.addImage"), attachFile: t("inputBar.toolbar.attachFile"), queue: t("inputBar.drawer.queueLabel") },
	}), [t]);
	const contextMenu: InputBarContextMenuViewProps | null = contextMenuModel.contextMenu;

	const handleKeyDown = useCallback(
		(event: KeyboardEvent): boolean => {
			// `/`、`@` 菜单打开时 Tab / Esc 归菜单。
			if (!trigger.slashOpen && !trigger.atOpen && inlineSuggestion.handleKeyDown(event)) return true;
			if (planMode.handleKeyDown(event)) {
				// Shift+Tab 切换计划模式时退出目标草稿态，维持「智能体 / 计划 / 目标」三态互斥。
				if (goalMode.composing) goalMode.setComposing(false);
				return true;
			}
			return false;
		},
		[goalMode, inlineSuggestion.handleKeyDown, planMode, trigger.atOpen, trigger.slashOpen],
	);

	const model: InputBarModel = {
		contentWidth: props.contentWidth ?? "compact",
		dropZone,
		isStreaming: session.isStreaming,
		sendPending: props.sendPending,
		stopState: session.stopState,
		pendingQuestion: interactions.pendingQuestion,
		pendingMcpElicitation: interactions.pendingMcpElicitation,
		pendingPlanReview: interactions.pendingPlanReview,
		imageAttachments,
		activeActions,
		appshotAttachment: draft.appshotAttachment,
		hasSession: session.hasSession,
		canSend: canSend,
		isEmpty: session.isBlank && captures.length === 0,
		showPlaceholder: session.placeholderVisible,
		hasCapsules,
		effectiveCwd: session.effectiveCwd,
		placeholderTexts: placeholderModel.placeholderTexts,
		placeholderRotating: placeholderModel.placeholderRotating,
		isFocused: trigger.isFocused,
		commands: {
			inputActions: actionBar,
			slashOpen: trigger.slashOpen,
			slashVisible: trigger.slashVisible,
			slashFilter: trigger.slashFilter,
			atOpen: trigger.atOpen,
			atFilter: trigger.atFilter,
			onTriggerChange: trigger.handleTriggerChange,
			onSlashClose: trigger.handleSlashClose,
			onSlashSelect: trigger.handleSlashSelect,
			onConnectorSelect: trigger.handleConnectorSelect,
			onAtClose: trigger.handleAtClose,
			onAtSelect: trigger.handleAtSelect,
				onOpen: trigger.handlePlusClick,
				allowCompaction: Boolean(session.activeSession),
			},
		drawerItems,
		drawerActiveTab: trigger.drawerActiveTab,
		todo,
		backgroundTasks,
		goal,
		bottomPanelPills,
		speechInput: speechInput,
		hasPromptAttachment: Boolean(draft.promptAttachment),
		promptAttachmentIcon: draft.promptAttachment?.icon,
		promptAttachmentIconUrl: draft.promptAttachment?.ownerPluginIconUrl,
		promptAttachmentLabel: draft.promptAttachment?.label,
		promptAttachmentLabels: draft.promptAttachment?.labels ?? (draft.promptAttachment ? [draft.promptAttachment.label] : undefined),
		pendingMessageEdit: Boolean(draft.pendingMessageEdit),
		pendingEditHint: t(
			draft.pendingMessageEdit?.mode === "branch" ? "messageList.edit.pendingBranchHint" : "messageList.edit.pendingHint",
		),
		cancelPendingEditLabel: t("messageList.interrupt.cancel"),
		contextMenu,
		editor: { namespace: "chat-input" },
		leadingTools: [
			{ kind: "execution-mode", model: executionModeModel },
			...(goalVisible ? [{ kind: "conversation-mode" as const, model: conversationModeModel }] : []),
		],
		trailingTools: contextUsageModel ? [{ kind: "context-usage", model: contextUsageModel }] : [],
		sendBehavior: composingGoal ? "direct" : "queueable",
		labels,
		actions: {
			setFocused: trigger.setIsFocused,
			setDrawerActiveTab: trigger.setDrawerActiveTab,
			handleEnter: trigger.handleEnter,
			handleKeyDown,
			handleContextMenu: contextMenuModel.onContextMenu,
			removeImage: attachments.removeImage,
			openImagePreview: attachments.openImagePreview,
			removePromptAttachment: attachments.removePromptAttachment,
			removeAppshot: attachments.removeAppshot,
			handleSelectImages: attachments.handleSelectImages,
			handleSelectFiles: attachments.handleSelectFiles,
			handleSend: trigger.handleSend,
			handleAbort: trigger.handleAbort,
			cancelPendingEdit: attachments.cancelPendingEdit,
		},
	};

	return (
		<InputBar model={model}>
			<InputBarToolbar model={model}>
				<PluginComposerActions
					surface={session.activeSession ? "conversation" : "new-session"}
					cwd={session.effectiveCwd || null}
				/>
				<InputBarModelAction visible={!model.commands?.slashOpen} />
			</InputBarToolbar>
		</InputBar>
	);
});
