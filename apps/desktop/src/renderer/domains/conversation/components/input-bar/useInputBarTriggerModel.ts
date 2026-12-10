import type { SkillInfo } from "@preload/api";
import { useEffectiveShortcut } from "@shared/hooks/useShortcuts";
import { recordInputFilesAdded } from "@shared/lib/app-monitor-events";
import { isImagePath } from "@shared/lib/input-tokens";
import { perfSendBegin, perfSendMark } from "@shared/lib/perf-send";
import { matchesShortcut } from "@shared/lib/platform";
import { chatDisplayPreferencesAtom } from "@shared/store/atoms";
import { useAtomValue } from "jotai";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AtPanelItem, AtPanelSelection } from "../AtPanel";
import { PANEL_REVEAL_MS } from "../command-panel/constants";
import {
	type ConnectorTokenInput,
	focusInputEditor,
	insertConnectorToken,
	insertFileToken,
	insertImageToken,
	insertSkillToken,
} from "./editor/inputEditorHandle";
import type { TriggerAnchor, TriggerMatch } from "./editor/tokens/trigger";
import type { SendInteractionContext } from "./types";
import { useInputBarPanelModel } from "./useInputBarPanelModel";

interface DismissedTrigger {
	kind: TriggerMatch["kind"];
	anchor: TriggerAnchor | null;
}

function isSameDismissedTrigger(dismissed: DismissedTrigger | null, next: TriggerMatch | null): boolean {
	if (!dismissed || !next || dismissed.kind !== next.kind) return false;
	if (dismissed.anchor) {
		return (
			next.anchor?.nodeKey === dismissed.anchor.nodeKey && next.anchor?.startOffset === dismissed.anchor.startOffset
		);
	}
	return next.anchor === undefined && next.length > 0;
}

async function readFileSize(path: string, isDirectory: boolean): Promise<number | undefined> {
	if (isDirectory) return undefined;
	const stat = await window.tengen.fs.stat(path).catch(() => null);
	return stat && stat.size > 0 ? stat.size : undefined;
}

export function useInputBarTriggerModel({
	hasSession,
	isStreaming,
	isEmpty,
	canSend,
	firstSuggestion,
	activeSession,
	focusInputRequest,
	activityWorkspaceId,
	hasQueueItems,
	onExpandedChange,
	onSend,
	onAbort,
	onAtItemSelect,
}: {
	hasSession: boolean;
	isStreaming: boolean;
	isEmpty: boolean;
	canSend: boolean;
	firstSuggestion?: string;
	activeSession: { cwd: string; runtimeId: string } | null;
	focusInputRequest: number;
	activityWorkspaceId?: string;
	hasQueueItems?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	onSend: (overrideText?: string, context?: SendInteractionContext) => Promise<void>;
	onAbort: () => Promise<void>;
	/** Handles connector supplied @ candidates while keeping file handling shared. */
	onAtItemSelect?: (item: AtPanelItem) => void;
}) {
	const steerShortcut = useEffectiveShortcut("steer-message");
	const { sendKey } = useAtomValue(chatDisplayPreferencesAtom);
	// Lexical dispatches KEY_ENTER through its command pipeline. A browser/IME
	// replay can deliver the same KeyboardEvent more than once; consume an event
	// identity only once so Ctrl+Enter cannot create duplicate Team requests.
	const handledEnterEvents = useRef(new WeakSet<KeyboardEvent>());
	const [isFocused, setIsFocused] = useState(false);
	const [trigger, setTrigger] = useState<TriggerMatch | null>(null);
	const dismissedTriggerRef = useRef<DismissedTrigger | null>(null);
	const { drawerActiveTab, setDrawerActiveTab, openTodoPanel } = useInputBarPanelModel(
		activeSession,
		activityWorkspaceId,
		{ hasQueueItems },
	);

	const slashOpen = trigger?.kind === "slash";
	const atOpen = trigger?.kind === "at";
	const slashFilter = trigger?.kind === "slash" ? `/${trigger.query}` : "";
	const atFilter = trigger?.kind === "at" ? `@${trigger.query}` : "";
	const [slashVisible, setSlashVisible] = useState(false);

	// 切换会话时重置面板与抑制状态，避免旧会话的触发锚点残留。
	// biome-ignore lint/correctness/useExhaustiveDependencies: 依赖仅用于会话切换时重置状态
	useEffect(() => {
		dismissedTriggerRef.current = null;
		setTrigger(null);
	}, [activeSession?.runtimeId]);

	useEffect(() => onExpandedChange?.(slashOpen), [onExpandedChange, slashOpen]);
	useEffect(() => {
		if (slashOpen) {
			setSlashVisible(true);
			return;
		}
		const timer = window.setTimeout(() => setSlashVisible(false), PANEL_REVEAL_MS);
		return () => window.clearTimeout(timer);
	}, [slashOpen]);
	useEffect(() => {
		if (hasSession && !isStreaming) focusInputEditor();
	}, [hasSession, isStreaming]);
	useEffect(() => {
		if (focusInputRequest > 0) focusInputEditor();
	}, [focusInputRequest]);

	const handleSend = useCallback(() => {
		const interactionId = perfSendBegin("send-button");
		void onSend(undefined, { interactionId, streamingBehavior: "followUp" });
		perfSendMark("handler-return", interactionId);
	}, [onSend]);
	const handleAbort = useCallback(async () => {
		try {
			await onAbort();
		} catch (error) {
			console.error("[useInputBarTriggerModel] abort failed", error);
			throw error;
		}
	}, [onAbort]);
	const handleEnter = useCallback(
		(event?: KeyboardEvent): boolean => {
			if (event?.repeat) return true;
			const matchesSteer = Boolean(event && matchesShortcut(event, steerShortcut));
			const matchesModEnter = Boolean(event && matchesShortcut(event, "mod+enter"));
			if (sendKey === "mod+enter" && event) {
				// Ctrl/⌘+Enter 发送模式下，普通 Enter 交还编辑器换行；
				// 仅当按下 mod+enter 或命中用户自定义的（非 mod+enter）steer 快捷键时触发发送。
				const matchesCustomSteer = matchesSteer && steerShortcut !== "mod+enter";
				if (!matchesModEnter && !matchesCustomSteer) return false;
			}
			if (event) {
				if (handledEnterEvents.current.has(event)) return true;
				handledEnterEvents.current.add(event);
			}
			// 发送键为 mod+enter 且 steer 仍为默认 mod+enter 时，流式期间按 mod+enter 走常规排队，避免误打断。
			const streamingBehavior =
				sendKey === "mod+enter" && steerShortcut === "mod+enter" ? "followUp" : matchesSteer ? "steer" : "followUp";
			if (canSend) {
				const interactionId = perfSendBegin("enter");
				void onSend(undefined, { interactionId, streamingBehavior });
				perfSendMark("handler-return", interactionId);
				return true;
			}
			if (isStreaming && hasSession && !isEmpty) {
				void onSend(undefined, { streamingBehavior });
				return true;
			}
			if (hasSession && !isStreaming && isEmpty && firstSuggestion) {
				const interactionId = perfSendBegin("suggestion-enter");
				void onSend(firstSuggestion, { interactionId });
				perfSendMark("handler-return", interactionId);
				return true;
			}
			return false;
		},
		[canSend, firstSuggestion, hasSession, isEmpty, isStreaming, onSend, sendKey, steerShortcut],
	);

	const handleTriggerChange = useCallback((next: TriggerMatch | null) => {
		if (isSameDismissedTrigger(dismissedTriggerRef.current, next)) {
			setTrigger(null);
			return;
		}
		dismissedTriggerRef.current = null;
		setTrigger(next);
	}, []);
	const dismissTrigger = useCallback(() => {
		if (!trigger) return;
		// 仅文本触发（带文档锚点或 length > 0）需要抑制同一次触发会话；
		// 点击命令按钮打开的手动面板不对应编辑器中的 `/`，关闭后不应抑制后续输入 `/`。
		if (trigger.anchor || trigger.length > 0) {
			dismissedTriggerRef.current = {
				kind: trigger.kind,
				anchor: trigger.anchor ?? null,
			};
		}
		setTrigger(null);
	}, [trigger]);
	const handleSlashSelect = useCallback((skill: SkillInfo, icon?: string) => {
		insertSkillToken(skill.name, skill.alias, icon, { replaceTrigger: true });
		dismissedTriggerRef.current = null;
		setTrigger(null);
		focusInputEditor();
	}, []);
	const handleConnectorSelect = useCallback((connector: ConnectorTokenInput) => {
		insertConnectorToken(connector, { replaceTrigger: true });
		dismissedTriggerRef.current = null;
		setTrigger(null);
		focusInputEditor();
	}, []);
	const handleAtSelect = useCallback(
		async (selection: AtPanelSelection) => {
			if (!("path" in selection)) {
				onAtItemSelect?.(selection);
				dismissedTriggerRef.current = null;
				setTrigger(null);
				focusInputEditor();
				return;
			}
			const file = selection;
			if (isImagePath(file.path)) insertImageToken(file.path, { replaceTrigger: true });
			else insertFileToken(file.path, file.isDirectory, { replaceTrigger: true });
			dismissedTriggerRef.current = null;
			setTrigger(null);
			const sizeBytes = await readFileSize(file.path, file.isDirectory);
			recordInputFilesAdded("at-panel", [
				{
					path: file.path,
					name: file.name,
					isDirectory: file.isDirectory,
					...(sizeBytes === undefined ? {} : { sizeBytes }),
				},
			]);
			focusInputEditor();
		},
		[onAtItemSelect],
	);
	const handlePlusClick = useCallback(() => {
		if (!hasSession) return;
		if (trigger?.kind === "slash") {
			dismissTrigger();
		} else {
			dismissedTriggerRef.current = null;
			setTrigger({ kind: "slash", query: "", length: 0 });
		}
		// The trigger button receives the click, so the editor would otherwise stay blurred
		// and the next `/` or search text would never reach Lexical.
		focusInputEditor();
	}, [dismissTrigger, hasSession, trigger?.kind]);

	return {
		atFilter,
		atOpen,
		drawerActiveTab,
		handleAbort,
		handleAtClose: dismissTrigger,
		handleAtSelect,
		handleConnectorSelect,
		handleEnter,
		handlePlusClick,
		handleSend,
		handleSlashClose: dismissTrigger,
		handleSlashSelect,
		handleTriggerChange,
		isFocused,
		openTodoPanel,
		setDrawerActiveTab,
		setIsFocused,
		slashFilter,
		slashOpen,
		slashVisible,
	};
}
