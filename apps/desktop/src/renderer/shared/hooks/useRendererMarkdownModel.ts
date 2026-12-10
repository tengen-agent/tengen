import { useNarrowScreen } from "@shared/hooks/useNarrowScreen";
import { resolveLocalFilePath } from "@shared/lib/resolve-local-file-path";
import { isSubPath, pathBasename } from "@shared/lib/utils";
import type { RendererMarkdownModel } from "@shared/models/renderer-markdown-model";
import {
	activeSessionAtom,
	activityPanelOpenAtom,
	activityPanelTabByProjectAtom,
	filePreviewAtom,
	linkOpenTargetAtom,
	openInlineFilePreviewAtom,
	openUrlInActivityWorkspaceAtom,
	resolvedThemeAtom,
	resolveLinkOpenTarget,
} from "@shared/store/atoms";
import { showToast } from "@shared/store/toast-atoms";
import { isSshProjectUri } from "@tengen/ssh-transport/project-uri";
import { getExtension, IMAGE_EXTENSIONS } from "@tengen-agent/theme-ui/file-preview/types";
import { getFileIcon } from "@tengen-agent/theme-ui/shared/fileIcons";
import { atom, useAtomValue, useSetAtom } from "jotai";
import { selectAtom } from "jotai/utils";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useMarkdownHost } from "./useMarkdownHost";
import { useMarkdownLabels } from "./useMarkdownLabels";

const EXTRA_LIGHTBOX_IMAGE_EXTENSIONS = new Set(["svg", "bmp", "avif"]);

/** 判断文件名是否为图片生成物，点击时优先在全局放大浮窗中查看而非打开侧边栏文件列表。 */
export function isImageFileName(name: string): boolean {
	const ext = getExtension(name);
	return IMAGE_EXTENSIONS.has(ext) || EXTRA_LIGHTBOX_IMAGE_EXTENSIONS.has(ext);
}

const activeCwdAtom = selectAtom(activeSessionAtom, (session) => session?.cwd ?? null);
const noActiveCwdAtom = atom(null);

/** Connects renderer state and file/url actions to the host-neutral markdown view. */
export function useRendererMarkdownModel(
	cwdOverride?: string | null,
	preferInlinePreview = true,
	workspaceIdOverride?: string,
): RendererMarkdownModel {
	const labels = useMarkdownLabels();
	const { t } = useTranslation("chat");
	const theme = useAtomValue(resolvedThemeAtom);
	const activeCwd = useAtomValue(cwdOverride === undefined ? activeCwdAtom : noActiveCwdAtom);
	const setFilePreview = useSetAtom(filePreviewAtom);
	const openInlineFilePreview = useSetAtom(openInlineFilePreviewAtom);
	const setActivityPanelOpen = useSetAtom(activityPanelOpenAtom);
	const setActivityTabByProject = useSetAtom(activityPanelTabByProjectAtom);
	const openUrlInWorkspace = useSetAtom(openUrlInActivityWorkspaceAtom);
	const linkOpenTarget = useAtomValue(linkOpenTargetAtom);
	const narrow = useNarrowScreen();
	const cwd = cwdOverride === undefined ? activeCwd : cwdOverride;
	const workspaceId = workspaceIdOverride ?? cwd;
	const host = useMarkdownHost(cwd);

	const onOpenFile = useCallback(
		(path: string) => {
			const resolved = resolveLocalFilePath(path, cwd);
			const name = pathBasename(resolved);
			if (isImageFileName(name)) {
				setFilePreview({ name, path: resolved, kind: "image" });
				return;
			}
			if (preferInlinePreview && !narrow && cwd && isSubPath(resolved, cwd)) {
				setActivityPanelOpen(true);
				if (workspaceId) {
					setActivityTabByProject((previous) => new Map(previous).set(workspaceId, "file"));
				}
				openInlineFilePreview({ name, path: resolved });
				return;
			}
			setFilePreview({ name, path: resolved });
		},
		[
			preferInlinePreview,
			narrow,
			cwd,
			workspaceId,
			setFilePreview,
			openInlineFilePreview,
			setActivityPanelOpen,
			setActivityTabByProject,
		],
	);
	const revealFile = useCallback(
		(path: string) => {
			const resolved = resolveLocalFilePath(path, cwd);
			// showItemInFolder 遇到不存在的路径会静默无反应，先确认文件还在。
			void window.tengen.fs
				.stat(resolved)
				.catch(() => null)
				.then((stat) => {
					if (stat) {
						void window.tengen.shell.showItemInFolder(resolved);
						return;
					}
					showToast({ variant: "warning", message: t("markdown.fileMissing", { path: resolved }) });
				});
		},
		[cwd, t],
	);
	// 远程项目里的文件在远端机器上，本机文件管理器定位不到。
	const onRevealFile = cwd && isSshProjectUri(cwd) ? undefined : revealFile;
	const onOpenUrl = useCallback(
		(url: string, options?: { alternate?: boolean }) => {
			const target = resolveLinkOpenTarget(linkOpenTarget, options?.alternate === true);
			// 内置浏览器只承载网页，且要挂在某个工作空间下；其余情况交给系统（邮件地址走邮件客户端）。
			if (target === "builtin" && workspaceId && /^https?:/i.test(url)) {
				openUrlInWorkspace({ workspaceId, url });
				return;
			}
			void window.tengen.shell.openExternal(url).catch((error: unknown) => {
				console.warn("[markdown] open external link failed", error);
			});
		},
		[linkOpenTarget, openUrlInWorkspace, workspaceId],
	);
	const getFileIconClass = useCallback((fileName: string) => getFileIcon(fileName, false, false), []);

	return useMemo(
		() => ({
			theme: theme === "dark" ? "dark" : "light",
			labels,
			host,
			getFileIconClass,
			onOpenFile,
			onRevealFile,
			onOpenUrl,
		}),
		[theme, labels, host, getFileIconClass, onOpenFile, onRevealFile, onOpenUrl],
	);
}
