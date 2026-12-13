import { useNarrowScreen } from "@shared/hooks/useNarrowScreen";
import { resolveLocalFilePath } from "@shared/lib/resolve-local-file-path";
import { isSubPath, pathBasename } from "@shared/lib/utils";
import {
	activeSessionAtom,
	activityPanelOpenAtom,
	activityPanelTabByProjectAtom,
	filePreviewAtom,
	openInlineFilePreviewAtom,
} from "@shared/store/atoms";
import { getExtension, IMAGE_EXTENSIONS } from "@tengen-agent/theme-ui/file-preview/types";
import { useSetAtom } from "jotai";
import { selectAtom } from "jotai/utils";
import { useCallback } from "react";

const EXTRA_LIGHTBOX_IMAGE_EXTENSIONS = new Set(["svg", "bmp", "avif"]);

/** 判断文件名是否为图片生成物，点击时优先在全局放大浮窗中查看而非打开侧边栏文件列表。 */
export function isImageFileName(name: string): boolean {
	const ext = getExtension(name);
	return IMAGE_EXTENSIONS.has(ext) || EXTRA_LIGHTBOX_IMAGE_EXTENSIONS.has(ext);
}

export const activeSessionCwdAtom = selectAtom(activeSessionAtom, (session) => session?.cwd ?? null);

/**
 * 点开一个文件引用：项目内的文件在活动面板里预览（窄屏除外），其余路径走全屏预览。
 * 消息里的文件徽标与输入框里的文件 token 共用这一个入口，点开的效果才一致。
 */
export function useOpenFilePreview(
	cwd: string | null,
	workspaceId: string | null,
	preferInlinePreview = true,
): (path: string) => void {
	const setFilePreview = useSetAtom(filePreviewAtom);
	const openInlineFilePreview = useSetAtom(openInlineFilePreviewAtom);
	const setActivityPanelOpen = useSetAtom(activityPanelOpenAtom);
	const setActivityTabByProject = useSetAtom(activityPanelTabByProjectAtom);
	const narrow = useNarrowScreen();

	return useCallback(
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
}
