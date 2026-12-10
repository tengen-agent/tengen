// @vitest-environment jsdom
import { createStore } from "jotai";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyInitialFontSizePreferences,
	DEFAULT_FONT_SIZE_PREFERENCES,
	FONT_SIZE_STORAGE_KEY,
	fontSizePreferencesAtom,
	normalizeFontSizePreferences,
	normalizeProcessFontSize,
	normalizeUiFontSize,
	resolveEffectiveProcessFontSize,
	resolveProcessFontScale,
	resolveTerminalFontSize,
	resolveUiFontScale,
} from "./font-size";

afterEach(() => {
	localStorage.removeItem(FONT_SIZE_STORAGE_KEY);
	document.documentElement.style.removeProperty("--ui-font-scale");
	document.documentElement.style.removeProperty("--process-font-scale");
});

describe("font-size 规范化与换算", () => {
	it("将非法或偏离档位的输入吸附到合法档位，默认回落 14px 与跟随界面", () => {
		expect(normalizeUiFontSize(undefined)).toBe(14);
		expect(normalizeUiFontSize(Number.NaN)).toBe(14);
		expect(normalizeUiFontSize(17)).toBe(16);
		expect(normalizeUiFontSize(99)).toBe(20);
		expect(normalizeUiFontSize(8)).toBe(12);

		expect(normalizeProcessFontSize(undefined)).toBe("follow");
		expect(normalizeProcessFontSize("follow")).toBe("follow");
		expect(normalizeProcessFontSize("invalid")).toBe(12);
		expect(normalizeProcessFontSize(17)).toBe(16);
		expect(normalizeProcessFontSize(24)).toBe(20);

		expect(normalizeFontSizePreferences(null)).toEqual(DEFAULT_FONT_SIZE_PREFERENCES);
		expect(normalizeFontSizePreferences({ uiFontSize: 18, processFontSize: 16 })).toEqual({
			uiFontSize: 18,
			processFontSize: 16,
		});
	});

	it("按各自基准计算缩放倍率、过程有效字号与终端字号", () => {
		expect(resolveUiFontScale(14)).toBe(1);
		expect(resolveUiFontScale(20)).toBeCloseTo(20 / 14, 4);

		expect(resolveProcessFontScale("follow")).toBeNull();
		expect(resolveProcessFontScale(12)).toBe(1);
		expect(resolveProcessFontScale(18)).toBe(1.5);

		expect(resolveEffectiveProcessFontSize({ uiFontSize: 14, processFontSize: "follow" })).toBe(12);
		expect(resolveEffectiveProcessFontSize({ uiFontSize: 18, processFontSize: "follow" })).toBe(15.4);
		expect(resolveEffectiveProcessFontSize({ uiFontSize: 18, processFontSize: 16 })).toBe(16);

		expect(resolveTerminalFontSize(14)).toBe(12);
		expect(resolveTerminalFontSize(18)).toBe(15);
		expect(resolveTerminalFontSize(12)).toBe(10);
	});
});

describe("font-size 持久化与 DOM 变量同步", () => {
	it("修改 atom 后同步写入 localStorage 与 CSS 变量，切回跟随界面时清理 --process-font-scale", () => {
		const root = document.documentElement;
		const store = createStore();

		store.set(fontSizePreferencesAtom, { uiFontSize: 18 });
		expect(root.style.getPropertyValue("--ui-font-scale")).toBe("1.2857");
		expect(root.style.getPropertyValue("--process-font-scale")).toBe("");
		expect(JSON.parse(localStorage.getItem(FONT_SIZE_STORAGE_KEY) ?? "null")).toEqual({
			uiFontSize: 18,
			processFontSize: "follow",
		});

		store.set(fontSizePreferencesAtom, { processFontSize: 16 });
		expect(root.style.getPropertyValue("--ui-font-scale")).toBe("1.2857");
		expect(root.style.getPropertyValue("--process-font-scale")).toBe("1.3333");

		store.set(fontSizePreferencesAtom, { processFontSize: "follow" });
		expect(root.style.getPropertyValue("--process-font-scale")).toBe("");
	});

	it("首帧恢复函数在坏数据时安全回退默认，在有效数据时还原 CSS 变量", () => {
		const root = document.documentElement;

		localStorage.setItem(FONT_SIZE_STORAGE_KEY, "{broken json");
		expect(applyInitialFontSizePreferences()).toEqual(DEFAULT_FONT_SIZE_PREFERENCES);
		expect(root.style.getPropertyValue("--ui-font-scale")).toBe("1");
		expect(root.style.getPropertyValue("--process-font-scale")).toBe("");

		localStorage.setItem(FONT_SIZE_STORAGE_KEY, JSON.stringify({ uiFontSize: 16, processFontSize: 15 }));
		expect(applyInitialFontSizePreferences()).toEqual({ uiFontSize: 16, processFontSize: 15 });
		expect(root.style.getPropertyValue("--ui-font-scale")).toBe("1.1429");
		expect(root.style.getPropertyValue("--process-font-scale")).toBe("1.25");
	});
});
