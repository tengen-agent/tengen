import { atom } from "jotai";
import {
	activityPanelOpenAtom,
	activityPanelTabByProjectAtom,
	hiddenActivityTabsAtom,
	setActivityPanelWidthTabAtom,
} from "./activity-atoms";
import { activeSessionAtom } from "./chat-atoms";

const BROWSER_TAB_KEY = "browser";

export type LinkOpenTarget = "builtin" | "system";

export const LINK_OPEN_TARGET_STORAGE_KEY = "tengen-link-open-target";

function readCachedLinkOpenTarget(): LinkOpenTarget {
	try {
		return localStorage.getItem(LINK_OPEN_TARGET_STORAGE_KEY) === "system" ? "system" : "builtin";
	} catch {
		return "builtin";
	}
}

/**
 * 对话里网址链接的默认打开位置（设置 → 通用）。真相源是桌面配置文件，
 * localStorage 只做首屏缓存，启动后由 useAppInit 用配置值覆盖。
 */
export const linkOpenTargetAtom = atom<LinkOpenTarget>(readCachedLinkOpenTarget());

/** 写入内存与首屏缓存；落盘由调用方经 config.set 完成。 */
export const setLinkOpenTargetAtom = atom(null, (_get, set, target: LinkOpenTarget) => {
	set(linkOpenTargetAtom, target);
	try {
		localStorage.setItem(LINK_OPEN_TARGET_STORAGE_KEY, target);
	} catch {
		// 缓存写不进去不影响本次会话
	}
});

/** 右键「另一种方式」或 ⌘/Ctrl+点击时取反。 */
export function resolveLinkOpenTarget(preference: LinkOpenTarget, alternate: boolean): LinkOpenTarget {
	if (!alternate) return preference;
	return preference === "builtin" ? "system" : "builtin";
}

/**
 * 工作空间级内置浏览器当前活跃 URL 镜像：真相源位于 Electron Main 的 `BuiltinBrowserHost`，
 * 这里保留同步镜像供面板入口、状态判断与现有消费者读取。
 */
export const browserUrlByWorkspaceAtom = atom<Map<string, string>>(new Map<string, string>());

/** @deprecated Use browserUrlByWorkspaceAtom. */
export const browserUrlBySessionAtom = browserUrlByWorkspaceAtom;

export function getBrowserUrlForWorkspace(map: Map<string, string>, workspaceId: string | null): string | null {
	return workspaceId ? (map.get(workspaceId) ?? null) : null;
}

/** @deprecated Use getBrowserUrlForWorkspace. */
export const getBrowserUrlForSession = getBrowserUrlForWorkspace;

export interface OpenUrlInWorkspaceInput {
	workspaceId: string;
	url: string;
	newTab?: boolean;
	reuseMatchingOrigin?: boolean;
}

/** 仅展开活动面板并切到浏览器页签（供主进程 reveal-requested 或链接点击复用）。 */
export const revealBrowserTabForWorkspaceAtom = atom(null, (get, set, workspaceId: string) => {
	set(setActivityPanelWidthTabAtom, BROWSER_TAB_KEY);
	set(activityPanelOpenAtom, true);
	const hiddenMap = get(hiddenActivityTabsAtom);
	const hidden = hiddenMap.get(workspaceId);
	if (hidden?.includes(BROWSER_TAB_KEY)) {
		const next = new Map(hiddenMap);
		next.set(
			workspaceId,
			hidden.filter((key) => key !== BROWSER_TAB_KEY),
		);
		set(hiddenActivityTabsAtom, next);
	}
	set(activityPanelTabByProjectAtom, (prev) => new Map(prev).set(workspaceId, BROWSER_TAB_KEY));
});

/**
 * 在显式工作空间打开 URL：
 * 1. 先同步提交面板可见状态（UI 优先，不阻塞导航）；
 * 2. 随即通知主进程 `BuiltinBrowserHost` 开始加载，无需等待浏览器面板组件挂载。
 */
export const openUrlInActivityWorkspaceAtom = atom(null, (_get, set, input: OpenUrlInWorkspaceInput) => {
	set(browserUrlByWorkspaceAtom, (prev) => {
		const next = new Map(prev);
		next.set(input.workspaceId, input.url);
		return next;
	});
	set(revealBrowserTabForWorkspaceAtom, input.workspaceId);

	const browserApi = typeof window !== "undefined" ? window.tengen?.browser : undefined;
	if (browserApi?.navigate) {
		void browserApi
			.navigate({
				workspaceId: input.workspaceId,
				url: input.url,
				newTab: input.newTab,
				reuseMatchingOrigin: input.reuseMatchingOrigin,
				activate: true,
			})
			.catch(() => undefined);
	}
});

/** Ordinary-conversation adapter retained for callers that intentionally use activeSessionAtom. */
export const openUrlInBrowserAtom = atom(null, (get, set, url: string) => {
	const session = get(activeSessionAtom);
	if (!session) return;
	set(openUrlInActivityWorkspaceAtom, { workspaceId: session.cwd, url });
});

/** 回写某工作空间浏览器当前活跃标签的 URL 镜像。 */
export const setBrowserUrlForWorkspaceAtom = atom(
	null,
	(_get, set, payload: { workspaceId: string; url: string | null }) => {
		set(browserUrlByWorkspaceAtom, (prev) => {
			const next = new Map(prev);
			if (payload.url) next.set(payload.workspaceId, payload.url);
			else next.delete(payload.workspaceId);
			return next;
		});
	},
);

/** @deprecated Use setBrowserUrlForWorkspaceAtom. */
export const setBrowserUrlForSessionAtom = atom(null, (_get, set, payload: { sessionPath: string; url: string }) => {
	set(setBrowserUrlForWorkspaceAtom, { workspaceId: payload.sessionPath, url: payload.url });
});
