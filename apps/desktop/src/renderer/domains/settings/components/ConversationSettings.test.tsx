// @vitest-environment jsdom

import {
	CHAT_DISPLAY_PREFERENCES_STORAGE_KEY,
	chatDisplayPreferencesAtom,
	DEFAULT_CHAT_DISPLAY_PREFERENCES,
} from "@shared/store/atoms";
import { SettingsSidebarView } from "@tengen-agent/theme-ui/settings";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationSettings } from "./ConversationSettings";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, options?: { mod?: string }) => {
			const table: Record<string, string> = {
				"conversationDisplay.sectionTitle": "显示",
				"conversationDisplay.sectionDescription": "只影响呈现方式，不改变模型的行为。",
				"conversationDisplay.showThinking": "显示思考",
				"conversationDisplay.showThinkingDesc": "在对话过程中展示模型的思考内容。",
				"conversationDisplay.autoCollapseThinking": "已完成思考自动收起",
				"conversationDisplay.autoCollapseThinkingDesc": "完成后自动收起为单行。",
				"conversationDisplay.processDisplay": "过程显示",
				"conversationDisplay.processDisplayDesc": "控制执行步骤呈现方式。",
				"conversationDisplay.processModes.flat": "平铺显示",
				"conversationDisplay.processModes.keyTools": "关键工具优先",
				"conversationDisplay.processModes.collapsed": "全折叠显示",
				"conversationDisplay.autoCollapseCompletedGroups": "已完成小组自动收起",
				"conversationDisplay.autoCollapseCompletedGroupsDesc": "进入下一阶段时自动收起。",
				"conversationDisplay.autoCollapseLongCommandOutput": "自动折叠长命令输出",
				"conversationDisplay.autoCollapseLongCommandOutputDesc": "长输出默认折叠预览。",
				"conversationDisplay.smoothStreaming": "平滑流式显示",
				"conversationDisplay.smoothStreamingDesc": "平滑释放流式文本。",
				"conversationDisplay.showContextPercent": "显示上下文百分比",
				"conversationDisplay.showContextPercentDesc": "在上下文图标旁显示百分比。",
				"conversationDisplay.sendKey": "发送消息快捷键",
				"conversationDisplay.sendKeyDescEnter": "按 Enter 发送。",
				"conversationDisplay.sendKeyDescModEnter": `按 ${options?.mod ?? "Ctrl"} + Enter 发送。`,
				"conversationDisplay.sendKeys.enter": "Enter",
				"conversationDisplay.sendKeys.modEnter": `${options?.mod ?? "Ctrl"} + Enter`,
			};
			return table[key] ?? key;
		},
	}),
}));

beforeEach(() => {
	localStorage.clear();
});

afterEach(cleanup);

describe("ConversationSettings 对话显示偏好页", () => {
	it("切换过程显示模式、思考显示与长输出折叠后实时更新 atom 并持久化到 localStorage", async () => {
		const store = createStore();
		store.set(chatDisplayPreferencesAtom, DEFAULT_CHAT_DISPLAY_PREFERENCES);

		render(
			<Provider store={store}>
				<ConversationSettings />
			</Provider>,
		);

		// 默认：全折叠显示 + 已完成小组自动收起可见 + 显示思考开启
		expect(screen.getByRole("switch", { name: "已完成思考自动收起" })).toBeTruthy();
		expect(screen.getByRole("switch", { name: "已完成小组自动收起" })).toBeTruthy();

		// 切换到「平铺显示」后，「已完成小组自动收起」子项应隐藏
		await userEvent.click(screen.getByRole("button", { name: "平铺显示" }));
		expect(store.get(chatDisplayPreferencesAtom).processDisplayMode).toBe("flat");
		expect(screen.queryByRole("switch", { name: "已完成小组自动收起" })).toBeNull();

		// 关闭「显示思考」后，「已完成思考自动收起」子项应隐藏
		await userEvent.click(screen.getByRole("switch", { name: "显示思考" }));
		expect(store.get(chatDisplayPreferencesAtom).showThinking).toBe(false);
		expect(screen.queryByRole("switch", { name: "已完成思考自动收起" })).toBeNull();

		// 关闭「自动折叠长命令输出」「平滑流式显示」「显示上下文百分比」，并切换发送快捷键
		await userEvent.click(screen.getByRole("switch", { name: "自动折叠长命令输出" }));
		await userEvent.click(screen.getByRole("switch", { name: "平滑流式显示" }));
		await userEvent.click(screen.getByRole("switch", { name: "显示上下文百分比" }));
		await userEvent.click(screen.getByRole("button", { name: /\+ Enter$/i }));

		expect(store.get(chatDisplayPreferencesAtom).showContextPercent).toBe(false);
		expect(store.get(chatDisplayPreferencesAtom).sendKey).toBe("mod+enter");

		const saved = JSON.parse(localStorage.getItem(CHAT_DISPLAY_PREFERENCES_STORAGE_KEY) ?? "{}") as Record<
			string,
			unknown
		>;
		expect(saved).toMatchObject({
			showThinking: false,
			processDisplayMode: "flat",
			autoCollapseLongCommandOutput: false,
			smoothStreaming: false,
			showContextPercent: false,
			sendKey: "mod+enter",
		});
	});
});

describe("SettingsSidebarView 分组小标题", () => {
	it("按相邻 group 变化渲染分组小标题，窄屏模式下隐藏文字标题", () => {
		const tabs = [
			{ key: "general", group: "preferences", groupLabel: "偏好", icon: "icon-[solar--settings-linear]", label: "通用设置" },
			{ key: "conversation", group: "preferences", groupLabel: "偏好", icon: "icon-[solar--chat-round-line-linear]", label: "对话" },
			{ key: "models", group: "agent", groupLabel: "智能体", icon: "icon-[mdi--brain]", label: "模型配置" },
		];

		const { rerender } = render(
			<SettingsSidebarView
				activeTab="conversation"
				betaBadgeLabel="BETA"
				narrow={false}
				onSelectTab={() => undefined}
				tabs={tabs}
				title="设置"
			/>,
		);

		expect(screen.getAllByText("偏好")).toHaveLength(1);
		expect(screen.getAllByText("智能体")).toHaveLength(1);

		rerender(
			<SettingsSidebarView
				activeTab="conversation"
				betaBadgeLabel="BETA"
				narrow
				onSelectTab={() => undefined}
				tabs={tabs}
				title="设置"
			/>,
		);
		expect(screen.queryByText("偏好")).toBeNull();
		expect(screen.queryByText("智能体")).toBeNull();
	});
});
