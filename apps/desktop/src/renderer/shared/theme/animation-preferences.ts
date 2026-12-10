import { atom } from "jotai";

/** 动效偏好：只在渲染进程使用，像字号一样存在 localStorage，启动时同步读取。 */
export interface AnimationPreferences {
	/**
	 * 窗口失去焦点（还看得见，只是不在前台）时也暂停循环动画。默认关闭：运行中的转圈等指示
	 * 继续动；低性能设备打开后，切到别的应用就停下，省 GPU。最小化、隐藏到托盘时总是暂停。
	 */
	readonly pauseWhenUnfocused: boolean;
}

export const ANIMATION_PREFERENCES_STORAGE_KEY = "tengen-animation-preferences";

export const DEFAULT_ANIMATION_PREFERENCES: AnimationPreferences = {
	pauseWhenUnfocused: false,
};

export function normalizeAnimationPreferences(value: unknown): AnimationPreferences {
	if (typeof value !== "object" || value === null) return DEFAULT_ANIMATION_PREFERENCES;
	const record = value as Record<string, unknown>;
	return {
		pauseWhenUnfocused:
			typeof record.pauseWhenUnfocused === "boolean"
				? record.pauseWhenUnfocused
				: DEFAULT_ANIMATION_PREFERENCES.pauseWhenUnfocused,
	};
}

export function readStoredAnimationPreferences(): AnimationPreferences {
	if (typeof localStorage === "undefined") return DEFAULT_ANIMATION_PREFERENCES;
	try {
		const raw = localStorage.getItem(ANIMATION_PREFERENCES_STORAGE_KEY);
		if (!raw) return DEFAULT_ANIMATION_PREFERENCES;
		return normalizeAnimationPreferences(JSON.parse(raw) as unknown);
	} catch {
		return DEFAULT_ANIMATION_PREFERENCES;
	}
}

function writeStoredAnimationPreferences(preferences: AnimationPreferences): void {
	if (typeof localStorage === "undefined") return;
	try {
		localStorage.setItem(ANIMATION_PREFERENCES_STORAGE_KEY, JSON.stringify(preferences));
	} catch {
		// 存储不可用或配额满时，当前窗口仍按内存中的偏好生效。
	}
}

type AnimationPreferencesListener = (preferences: AnimationPreferences) => void;
const listeners = new Set<AnimationPreferencesListener>();

/** 订阅偏好变化：后台动画暂停策略装在 React 之外（见 main.tsx），靠它跟随设置切换。 */
export function subscribeAnimationPreferences(listener: AnimationPreferencesListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

const initialAnimationPreferencesAtom = atom(() => readStoredAnimationPreferences());
const animationPreferencesOverrideAtom = atom<AnimationPreferences | null>(null);

export const animationPreferencesAtom = atom(
	(get) => get(animationPreferencesOverrideAtom) ?? get(initialAnimationPreferencesAtom),
	(get, set, patch: Partial<AnimationPreferences>) => {
		const current = get(animationPreferencesOverrideAtom) ?? get(initialAnimationPreferencesAtom);
		const next = normalizeAnimationPreferences({ ...current, ...patch });
		set(animationPreferencesOverrideAtom, next);
		writeStoredAnimationPreferences(next);
		for (const listener of listeners) listener(next);
	},
);
