import { i18n } from "@shared/i18n";
import { conversationBucketCwd, defaultConversationCwdAtom, sessionsMapAtom } from "@shared/store/atoms";
import { getDefaultStore, useAtomValue } from "jotai";
import { useCallback, useMemo, useState } from "react";
import { enqueueSettingsAssistJob } from "./assistJobQueue";
import { buildSettingsAiAssistPromptParts } from "./buildPrompt";
import { getSettingsAiAssistEntry, type SettingsAiAssistCatalogEntry, type SettingsAiAssistTabId } from "./catalog";
import { flyToSidebarSession, readAiAssistOriginRect } from "./flyToSidebarSession";

export interface SettingsAiAssistModel {
	entry: SettingsAiAssistCatalogEntry;
	dialogOpen: boolean;
	intent: string;
	submitError: string | null;
	openDialog: () => void;
	closeDialog: () => void;
	setIntent: (value: string) => void;
	applyExample: (text: string) => void;
	/** Optional origin rect from the submit click — preferred so the orb starts on the popover button. */
	submit: (originRect?: DOMRect | null) => Promise<void>;
}

export function useSettingsAiAssist(tabId: SettingsAiAssistTabId): SettingsAiAssistModel | null {
	const entry = getSettingsAiAssistEntry(tabId);
	const defaultConversationCwd = useAtomValue(defaultConversationCwdAtom);

	const [dialogOpen, setDialogOpen] = useState(false);
	const [intent, setIntent] = useState("");
	const [submitError, setSubmitError] = useState<string | null>(null);

	const openDialog = useCallback(() => {
		setSubmitError(null);
		setDialogOpen(true);
	}, []);

	const closeDialog = useCallback(() => {
		setDialogOpen(false);
		setSubmitError(null);
	}, []);

	const applyExample = useCallback((text: string) => {
		setIntent(text);
		setSubmitError(null);
	}, []);

	const submit = useCallback(
		async (originFromClick?: DOMRect | null) => {
			if (!entry) return;
			const cwd = defaultConversationCwd?.trim() ?? "";
			if (!cwd || !window.tengen?.session?.create || !window.tengen?.session?.prompt) {
				setSubmitError(i18n.t("settings:aiAssist.error.noWorkspace"));
				return;
			}

			// Snapshot before clearing UI — each submit is an independent assist session.
			const { displayText, agentInstruction } = buildSettingsAiAssistPromptParts(entry, intent);
			const clickOk =
				originFromClick != null && originFromClick.width > 0 && originFromClick.height > 0 ? originFromClick : null;
			const originRect = clickOk ?? readAiAssistOriginRect();
			const tabIdForJob = entry.tabId;

			setSubmitError(null);
			setDialogOpen(false);
			setIntent("");

			// Path filled in when this job's background session creation resolves.
			let jobSessionPath: string | undefined;
			void flyToSidebarSession(originRect, {
				getSessionPath: () => jobSessionPath,
			});

			// 在后台创建独立会话并发送 prompt，不改写前台 activeSessionAtom，
			// 避免弹窗背后的主会话页被 AI 辅助会话突然顶替。
			enqueueSettingsAssistJob(async () => {
				const created = await window.tengen.session.create({ cwd }, "conversation");
				const sessionPath = created.sessionPath?.trim() || "";
				jobSessionPath = sessionPath || undefined;
				if (sessionPath) {
					const bucketCwd = conversationBucketCwd(created.cwd || cwd, cwd);
					getDefaultStore().set(sessionsMapAtom, (prev) => {
						const sessions = prev.get(bucketCwd) ?? [];
						if (sessions.some((s) => s.path === sessionPath)) return prev;
						const next = new Map(prev);
						next.set(bucketCwd, [
							...sessions,
							{
								id: created.sessionId,
								path: sessionPath,
								cwd: created.cwd || cwd,
								firstMessage: displayText.slice(0, 80) || i18n.t("chat:session.emptyMessageLabel"),
								modifiedAt: Date.now(),
							},
						]);
						return next;
					});
				}
				await window.tengen.session.prompt(created.sessionId, {
					text: displayText,
					metadata: {
						settingsAssistInstruction: agentInstruction,
						settingsAssistTabId: tabIdForJob,
					},
				});
			});
		},
		[defaultConversationCwd, entry, intent],
	);

	return useMemo(() => {
		if (!entry) return null;
		return {
			entry,
			dialogOpen,
			intent,
			submitError,
			openDialog,
			closeDialog,
			setIntent,
			applyExample,
			submit,
		};
	}, [entry, dialogOpen, intent, submitError, openDialog, closeDialog, applyExample, submit]);
}
