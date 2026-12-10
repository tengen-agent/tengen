import { atom } from "jotai";

/** 界面字体大小可选档位（以对话正文 14px 为基准标尺）。 */
export const UI_FONT_SIZE_STEPS = [12, 13, 14, 15, 16, 18, 20] as const;
export type UiFontSize = (typeof UI_FONT_SIZE_STEPS)[number];
export const UI_FONT_SIZE_DEFAULT: UiFontSize = 14;

/** 执行过程（思考 / 工具输出）文字大小可选档位（以思考/终端输出 12px 为基准标尺）。 */
export const PROCESS_FONT_SIZE_STEPS = [11, 12, 13, 14, 15, 16, 18, 20] as const;
export type ProcessFontSizeStep = (typeof PROCESS_FONT_SIZE_STEPS)[number];
export type ProcessFontSize = "follow" | ProcessFontSizeStep;
export const PROCESS_FONT_SIZE_DEFAULT: ProcessFontSize = "follow";
export const PROCESS_FONT_SIZE_BASE = 12;

export interface FontSizePreferences {
	readonly uiFontSize: UiFontSize;
	readonly processFontSize: ProcessFontSize;
}

export const FONT_SIZE_STORAGE_KEY = "tengen-font-size-preferences";

export const DEFAULT_FONT_SIZE_PREFERENCES: FontSizePreferences = {
	uiFontSize: UI_FONT_SIZE_DEFAULT,
	processFontSize: PROCESS_FONT_SIZE_DEFAULT,
};

function snapToNearestStep<T extends number>(value: unknown, steps: readonly T[], fallback: T): T {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	let nearest = steps[0] ?? fallback;
	for (const step of steps) {
		if (Math.abs(step - value) < Math.abs(nearest - value)) nearest = step;
	}
	return nearest;
}

export function normalizeUiFontSize(value: unknown): UiFontSize {
	return snapToNearestStep(value, UI_FONT_SIZE_STEPS, UI_FONT_SIZE_DEFAULT);
}

export function normalizeProcessFontSize(value: unknown): ProcessFontSize {
	if (value === "follow" || value === undefined || value === null) return PROCESS_FONT_SIZE_DEFAULT;
	return snapToNearestStep(value, PROCESS_FONT_SIZE_STEPS, PROCESS_FONT_SIZE_BASE);
}

export function normalizeFontSizePreferences(value: unknown): FontSizePreferences {
	if (typeof value !== "object" || value === null) return DEFAULT_FONT_SIZE_PREFERENCES;
	const record = value as Record<string, unknown>;
	return {
		uiFontSize: normalizeUiFontSize(record.uiFontSize),
		processFontSize: normalizeProcessFontSize(record.processFontSize),
	};
}

export function uiFontSizeStepIndex(size: UiFontSize): number {
	return UI_FONT_SIZE_STEPS.indexOf(normalizeUiFontSize(size));
}

export function processFontSizeStepIndex(size: ProcessFontSizeStep): number {
	return PROCESS_FONT_SIZE_STEPS.indexOf(snapToNearestStep(size, PROCESS_FONT_SIZE_STEPS, PROCESS_FONT_SIZE_BASE));
}

/** 界面字号缩放倍率：14px 对应 1。 */
export function resolveUiFontScale(uiFontSize: UiFontSize): number {
	return normalizeUiFontSize(uiFontSize) / UI_FONT_SIZE_DEFAULT;
}

/** 执行过程（思考 / 工具输出）实际生效的视觉基准字号（px）。 */
export function resolveEffectiveProcessFontSize(preferences: FontSizePreferences): number {
	if (preferences.processFontSize !== "follow") return preferences.processFontSize;
	return Math.round(PROCESS_FONT_SIZE_BASE * resolveUiFontScale(preferences.uiFontSize) * 10) / 10;
}

/**
 * 执行过程（思考 / 工具输出）缩放倍率。
 * 选「跟随界面」时返回 null，表示不覆盖 CSS `--process-font-scale`，由作用域自然继承 `--ui-font-scale`。
 */
export function resolveProcessFontScale(processFontSize: ProcessFontSize): number | null {
	if (processFontSize === "follow") return null;
	return snapToNearestStep(processFontSize, PROCESS_FONT_SIZE_STEPS, PROCESS_FONT_SIZE_BASE) / PROCESS_FONT_SIZE_BASE;
}

/** 内置终端（xterm.js）跟随界面字号后的整数像素大小。 */
export function resolveTerminalFontSize(uiFontSize: UiFontSize, baseSize = 12): number {
	return Math.max(10, Math.round(baseSize * resolveUiFontScale(uiFontSize)));
}

function formatScaleCssValue(scale: number): string {
	return Number(scale.toFixed(4)).toString();
}

export function applyFontSizePreferences(
	preferences: FontSizePreferences,
	root: HTMLElement = document.documentElement,
): void {
	const normalized = normalizeFontSizePreferences(preferences);
	const uiScale = resolveUiFontScale(normalized.uiFontSize);
	const processScale = resolveProcessFontScale(normalized.processFontSize);

	root.style.setProperty("--ui-font-scale", formatScaleCssValue(uiScale));
	if (processScale === null) {
		root.style.removeProperty("--process-font-scale");
	} else {
		root.style.setProperty("--process-font-scale", formatScaleCssValue(processScale));
	}
}

export function readStoredFontSizePreferences(): FontSizePreferences {
	if (typeof localStorage === "undefined") return DEFAULT_FONT_SIZE_PREFERENCES;
	try {
		const raw = localStorage.getItem(FONT_SIZE_STORAGE_KEY);
		if (!raw) return DEFAULT_FONT_SIZE_PREFERENCES;
		return normalizeFontSizePreferences(JSON.parse(raw) as unknown);
	} catch {
		return DEFAULT_FONT_SIZE_PREFERENCES;
	}
}

function writeStoredFontSizePreferences(preferences: FontSizePreferences): void {
	if (typeof localStorage === "undefined") return;
	try {
		localStorage.setItem(FONT_SIZE_STORAGE_KEY, JSON.stringify(preferences));
	} catch {
		// 存储不可用或配额满时，当前窗口仍保留内存中的字号偏好。
	}
}

export function applyInitialFontSizePreferences(): FontSizePreferences {
	const preferences = readStoredFontSizePreferences();
	if (typeof document !== "undefined") {
		applyFontSizePreferences(preferences, document.documentElement);
	}
	return preferences;
}

const initialFontSizePreferencesAtom = atom(() => readStoredFontSizePreferences());
const fontSizePreferencesOverrideAtom = atom<FontSizePreferences | null>(null);

export const fontSizePreferencesAtom = atom(
	(get) => get(fontSizePreferencesOverrideAtom) ?? get(initialFontSizePreferencesAtom),
	(get, set, patch: Partial<FontSizePreferences>) => {
		const current = get(fontSizePreferencesOverrideAtom) ?? get(initialFontSizePreferencesAtom);
		const next = normalizeFontSizePreferences({ ...current, ...patch });
		set(fontSizePreferencesOverrideAtom, next);
		if (typeof document !== "undefined") {
			applyFontSizePreferences(next, document.documentElement);
		}
		writeStoredFontSizePreferences(next);
	},
);
