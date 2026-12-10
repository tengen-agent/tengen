import { atom } from "jotai";

export const PROCESS_DISPLAY_MODES = ["flat", "key_tools", "collapsed"] as const;
export type ProcessDisplayMode = (typeof PROCESS_DISPLAY_MODES)[number];

export const CHAT_SEND_KEYS = ["enter", "mod+enter"] as const;
export type ChatSendKey = (typeof CHAT_SEND_KEYS)[number];

export interface ChatDisplayPreferences {
	/** 是否显示模型思考过程（Thinking block）。 */
	readonly showThinking: boolean;
	/** 思考完成后自动收起为单行折叠条（仅 showThinking 为 true 时生效）。 */
	readonly autoCollapseThinking: boolean;
	/** 过程显示模式：平铺显示 / 关键工具优先 / 全折叠显示（默认）。 */
	readonly processDisplayMode: ProcessDisplayMode;
	/** 流式执行进入下一阶段/小组时，自动收起已完成的上一个小组（仅非平铺模式生效）。 */
	readonly autoCollapseCompletedGroups: boolean;
	/** 长命令（>3 行）或长输出（>6 行）默认折叠预览，避免长日志刷屏。 */
	readonly autoCollapseLongCommandOutput: boolean;
	/** 平滑流式释放正文；系统开启减少动态效果时自动降级。 */
	readonly smoothStreaming: boolean;
	/** 是否在输入栏上下文圆环旁显示占用百分比。 */
	readonly showContextPercent: boolean;
	/** 输入栏发送消息的快捷键：Enter 或 Ctrl/⌘ + Enter。 */
	readonly sendKey: ChatSendKey;
}

export const CHAT_DISPLAY_PREFERENCES_STORAGE_KEY = "tengen-chat-display-preferences";

export const DEFAULT_CHAT_DISPLAY_PREFERENCES: ChatDisplayPreferences = {
	showThinking: true,
	autoCollapseThinking: true,
	processDisplayMode: "collapsed",
	autoCollapseCompletedGroups: true,
	autoCollapseLongCommandOutput: true,
	smoothStreaming: true,
	showContextPercent: true,
	sendKey: "enter",
};

export function isProcessDisplayMode(value: unknown): value is ProcessDisplayMode {
	return typeof value === "string" && PROCESS_DISPLAY_MODES.some((mode) => mode === value);
}

export function isChatSendKey(value: unknown): value is ChatSendKey {
	return typeof value === "string" && CHAT_SEND_KEYS.some((key) => key === value);
}

function readBoolean(record: Record<string, unknown>, key: keyof ChatDisplayPreferences, fallback: boolean): boolean {
	const value = record[key];
	return typeof value === "boolean" ? value : fallback;
}

export function normalizeChatDisplayPreferences(value: unknown): ChatDisplayPreferences {
	if (typeof value !== "object" || value === null) return DEFAULT_CHAT_DISPLAY_PREFERENCES;
	const record = value as Record<string, unknown>;
	return {
		showThinking: readBoolean(record, "showThinking", DEFAULT_CHAT_DISPLAY_PREFERENCES.showThinking),
		autoCollapseThinking: readBoolean(
			record,
			"autoCollapseThinking",
			DEFAULT_CHAT_DISPLAY_PREFERENCES.autoCollapseThinking,
		),
		processDisplayMode: isProcessDisplayMode(record.processDisplayMode)
			? record.processDisplayMode
			: DEFAULT_CHAT_DISPLAY_PREFERENCES.processDisplayMode,
		autoCollapseCompletedGroups: readBoolean(
			record,
			"autoCollapseCompletedGroups",
			DEFAULT_CHAT_DISPLAY_PREFERENCES.autoCollapseCompletedGroups,
		),
		autoCollapseLongCommandOutput: readBoolean(
			record,
			"autoCollapseLongCommandOutput",
			DEFAULT_CHAT_DISPLAY_PREFERENCES.autoCollapseLongCommandOutput,
		),
		smoothStreaming: readBoolean(record, "smoothStreaming", DEFAULT_CHAT_DISPLAY_PREFERENCES.smoothStreaming),
		showContextPercent: readBoolean(
			record,
			"showContextPercent",
			DEFAULT_CHAT_DISPLAY_PREFERENCES.showContextPercent,
		),
		sendKey: isChatSendKey(record.sendKey) ? record.sendKey : DEFAULT_CHAT_DISPLAY_PREFERENCES.sendKey,
	};
}

function readStoredPreferences(): ChatDisplayPreferences {
	if (typeof localStorage === "undefined") return DEFAULT_CHAT_DISPLAY_PREFERENCES;
	try {
		const raw = localStorage.getItem(CHAT_DISPLAY_PREFERENCES_STORAGE_KEY);
		if (!raw) return DEFAULT_CHAT_DISPLAY_PREFERENCES;
		return normalizeChatDisplayPreferences(JSON.parse(raw) as unknown);
	} catch {
		return DEFAULT_CHAT_DISPLAY_PREFERENCES;
	}
}

function writeStoredPreferences(preferences: ChatDisplayPreferences): void {
	if (typeof localStorage === "undefined") return;
	try {
		localStorage.setItem(CHAT_DISPLAY_PREFERENCES_STORAGE_KEY, JSON.stringify(preferences));
	} catch {
		// Ignore storage quota or privacy-mode errors; in-memory preference still updates.
	}
}

const chatDisplayPreferencesBaseAtom = atom<ChatDisplayPreferences>(readStoredPreferences());

export const chatDisplayPreferencesAtom = atom(
	(get) => get(chatDisplayPreferencesBaseAtom),
	(get, set, patch: Partial<ChatDisplayPreferences>) => {
		const next = normalizeChatDisplayPreferences({
			...get(chatDisplayPreferencesBaseAtom),
			...patch,
		});
		set(chatDisplayPreferencesBaseAtom, next);
		writeStoredPreferences(next);
	},
);
