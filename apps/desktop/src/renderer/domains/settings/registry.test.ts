// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import en from "@/shared/i18n/locales/en/settings.json";
import zh from "@/shared/i18n/locales/zh/settings.json";
import { matchCommandMenuEntry, tokenizeCommandMenuQuery } from "../command-menu/lib/match";
import { buildSettingsEntries } from "../command-menu/lib/sources";
import {
	filterVisibleSettingsTabs,
	getSettingsSectionsByTab,
	SETTINGS_TABS,
	type SettingsTabVisibilityContext,
} from "./registry";

const BASE: SettingsTabVisibilityContext = {
	isMac: false,
	isWindows: false,
};

function visibleKeys(context: Partial<SettingsTabVisibilityContext>): string[] {
	return filterVisibleSettingsTabs(SETTINGS_TABS, { ...BASE, ...context }).map((tab) => tab.key);
}

describe("设置标签可见性", () => {
	it("远程连接在所有平台上出现", () => {
		expect(visibleKeys({ isWindows: true })).toContain("remote");
		expect(visibleKeys({ isMac: true })).toContain("remote");
		expect(visibleKeys({})).toContain("remote");
	});

	it("macOnly 标签仅在 Mac 上出现", () => {
		expect(visibleKeys({ isMac: true })).toEqual(expect.arrayContaining(["appshot", "permissions"]));
		expect(visibleKeys({ isWindows: true })).not.toContain("appshot");
		expect(visibleKeys({ isWindows: true })).not.toContain("permissions");
	});

	it("无平台限制的标签在任何平台都可见", () => {
		for (const context of [{ isMac: true }, { isWindows: true }, {}]) {
			expect(visibleKeys(context)).toEqual(expect.arrayContaining(["general", "appearance", "models"]));
		}
	});
});

describe("实验性功能入口", () => {
	it("排在智能体分组末尾，在所有平台都可见", () => {
		expect(SETTINGS_TABS.filter((tab) => tab.group === "agent").at(-1)?.key).toBe("experimental");
		for (const context of [{ isMac: true }, { isWindows: true }, {}]) {
			expect(visibleKeys(context)).toContain("experimental");
		}
	});
});

describe("插件配置已迁出设置", () => {
	it("设置标签列表不再包含 extensions", () => {
		expect(SETTINGS_TABS.map((tab) => tab.key)).not.toContain("extensions");
	});
});

describe("网络协议搜索", () => {
	it.each(["HTTP/3", "quic"])("中英文命令菜单均可通过 %s 定位到通用设置", (query) => {
		for (const locale of [zh, en]) {
			const entries = buildSettingsEntries(BASE, (key) => locale[key]);
			const matched = entries.filter((entry) => matchCommandMenuEntry(entry, tokenizeCommandMenuQuery(query)));
			expect(matched.map((entry) => entry.action)).toEqual([
				{ kind: "openSettingsSection", tab: "general", section: "general-network-protocol" },
			]);
		}
		expect(getSettingsSectionsByTab("models").map((section) => section.id)).not.toContain("models-network");
	});
});

describe("应用环境分区", () => {
	it("只有运行时与开发工具两个分区，不再提供镜像源", () => {
		expect(getSettingsSectionsByTab("environment").map((section) => section.id)).toEqual([
			"environment-runtime",
			"environment-tools",
		]);
	});
});

describe("设置侧栏分组与重排序", () => {
	it("按偏好 → 智能体 → 工作区与数据 → 连接与渠道 → 工具与系统排布，并包含独立对话页且用量位于工作区与数据分区", () => {
		expect(SETTINGS_TABS.map((tab) => tab.key)).toEqual([
			"general",
			"appearance",
			"conversation",
			"shortcuts",
			"models",
			"context",
			"knowledge",
			"experimental",
			"spaces",
			"archive",
			"usage",
			"storage",
			"remote",
			"sshHosts",
			"im",
			"webhook",
			"launcher",
			"appshot",
			"pet",
			"environment",
			"permissions",
			"about",
		]);

		const conversationTab = SETTINGS_TABS.find((tab) => tab.key === "conversation");
		const usageTab = SETTINGS_TABS.find((tab) => tab.key === "usage");
		const aboutTab = SETTINGS_TABS.find((tab) => tab.key === "about");
		expect(conversationTab?.group).toBe("preferences");
		expect(usageTab?.group).toBe("workspace");
		expect(aboutTab?.group).toBe("system");
	});

	it("版本更新与开发者分区归属「关于」标签，不再留在「通用设置」中", () => {
		expect(getSettingsSectionsByTab("general").map((section) => section.id)).toEqual([
			"general-basics",
			"general-notifications",
			"general-network",
			"general-network-protocol",
		]);
		expect(getSettingsSectionsByTab("about").map((section) => section.id)).toEqual([
			"about-updates",
			"about-developer",
		]);
	});
});
